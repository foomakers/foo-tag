import { execFileSync } from 'node:child_process'
import { once } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest'
import type { InstallationTokenProvider } from '@learnn/connectors'
import { buildCreateArgs, type DockerPiProviderDeps } from '@learnn/execution'
import { recordingLogger, RecordingPublisher } from '@learnn/session/test-utils'
import { makeTestConfig, boundChannel } from '@learnn/shared/test-utils'
import type { ThreadSandbox } from '@learnn/shared'
import { dockerFactory, startCommands } from '../skills.js'
import { openTestDb, sqlitePorts } from '@learnn/storage-sqlite'

const dockerDeps = vi.hoisted(() => [] as DockerPiProviderDeps[])
const proxyProviders = vi.hoisted(() => [] as unknown[])
vi.mock('@learnn/execution', async importOriginal => {
  const actual = await importOriginal<typeof import('@learnn/execution')>()
  return {
    ...actual,
    createModelProxy: (options: Parameters<typeof actual.createModelProxy>[0]) => {
      proxyProviders.push(options.provider)
      return actual.createModelProxy(options)
    },
    createDockerPiFactory: (deps: DockerPiProviderDeps) => {
      dockerDeps.push(deps)
      return actual.createDockerPiFactory(deps)
    },
  }
})

const config = makeTestConfig({ github: {} })
let dir: string

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'pi-config-'))
  execFileSync('git', ['init', '-b', 'main'], { cwd: dir })
  execFileSync(
    'git',
    ['-c', 'user.name=T', '-c', 'user.email=t@t', 'commit', '--allow-empty', '-m', 'init'],
    { cwd: dir },
  )
})

afterAll(() => rm(dir, { recursive: true, force: true }))

beforeEach(() => {
  // Keep the service's Git transport local, including when validation is missing.
  vi.stubEnv('GIT_ALLOW_PROTOCOL', 'file')
  vi.stubEnv('GIT_CONFIG_COUNT', '1')
  vi.stubEnv('GIT_CONFIG_KEY_0', `url.${pathToFileURL(dir).href}.insteadOf`)
  vi.stubEnv('GIT_CONFIG_VALUE_0', `https://github.com/${boundChannel(config).repo}.git`)
  vi.stubEnv('SANDBOX_PROVIDER', 'docker-pi')
  vi.stubEnv('SANDBOX_CHANNEL_PROVIDERS', undefined)
  vi.stubEnv('PI_IMAGE', 'learnn/pi:1.4.0')
  vi.stubEnv('PI_CREDENTIAL_PROXY_SOCKET', undefined)
})

afterEach(() => {
  vi.unstubAllEnvs()
})

async function start(app = config, githubTokens?: InstallationTokenProvider) {
  const db = openTestDb()
  try {
    const result = await startCommands({
      config: app,
      ...(githubTokens && { githubTokens }),
      ports: sqlitePorts(db),
      dataDir: dirname(db.name),
      publisher: new RecordingPublisher(),
      logger: recordingLogger().logger,
    })
    return !!result.commands
  } finally {
    db.close()
  }
}

it.each([undefined, ' ', '--bad'])('r2-7 rejects PI_IMAGE %s for Docker', async value => {
  vi.stubEnv('PI_IMAGE', value)
  await expect(start()).rejects.toThrow('PI_IMAGE')
})

it.each([undefined, ' ', 'relative.sock', '/'])(
  'r2-7 rejects PI_CREDENTIAL_PROXY_SOCKET %s for a Docker override',
  async value => {
    vi.stubEnv('SANDBOX_PROVIDER', 'managed-agents')
    vi.stubEnv(
      'SANDBOX_CHANNEL_PROVIDERS',
      JSON.stringify({ [boundChannel(config).channelId]: 'docker-pi' }),
    )
    vi.stubEnv('PI_CREDENTIAL_PROXY_SOCKET', value)
    await expect(start()).rejects.toThrow('PI_CREDENTIAL_PROXY_SOCKET')
  },
)

it('r2-7 accepts a host Unix socket and image', async () => {
  const socket = join(dir, 'model.sock')
  const server = createServer().listen(socket)
  try {
    await once(server, 'listening')
    vi.stubEnv('PI_CREDENTIAL_PROXY_SOCKET', socket)
    await expect(start()).resolves.toBe(true)
  } finally {
    server.close()
    await once(server, 'close')
  }
})

it('r2-7 requires no Docker settings for a managed channel', async () => {
  vi.stubEnv(
    'SANDBOX_CHANNEL_PROVIDERS',
    JSON.stringify({ [boundChannel(config).channelId]: 'managed-agents' }),
  )
  vi.stubEnv('PI_IMAGE', undefined)
  vi.stubEnv('ANTHROPIC_AGENT_ID', 'agent_test')
  vi.stubEnv('ANTHROPIC_ENVIRONMENT_ID', 'env_test')
  await expect(start()).resolves.toBe(true)
})

it('builds a Docker spec with one credential and one leased model socket', async () => {
  const socket = join(dir, 'proxy.sock')
  const server = createServer().listen(socket)
  try {
    await once(server, 'listening')
    vi.stubEnv('PI_CREDENTIAL_PROXY_SOCKET', socket)
    dockerDeps.length = 0
    proxyProviders.length = 0
    await expect(start()).resolves.toBe(true)
    expect(proxyProviders).toEqual(['anthropic'])
    const deps = dockerDeps.at(-1)!
    const lease = { hostPath: join(dir, 'lease.sock'), containerPath: '/run/model-proxy.sock' }
    // Same composition as DockerPiSandboxProvider.startJob.
    const spec = {
      image: deps.image,
      workspaceDir: dir,
      sockets: [...deps.sockets, lease],
      command: ['pi'],
    }
    expect(() => buildCreateArgs(spec)).not.toThrow()
  } finally {
    server.close()
    await once(server, 'close')
  }
})

const app = makeTestConfig({ github: { app: { id: '123', privateKey: 'fixture' } } })

it('uses a current App read grant for the skill snapshot and every host checkout', async () => {
  const { repo } = boundChannel(app)
  const calls: Parameters<InstallationTokenProvider['token']>[] = []
  const socket = join(dir, 'app-proxy.sock')
  const server = createServer().listen(socket)
  try {
    await once(server, 'listening')
    vi.stubEnv('PI_CREDENTIAL_PROXY_SOCKET', socket)
    await expect(
      start(app, {
        token: async (...args) => {
          calls.push(args)
          return { ok: true, value: 'app-' + calls.length }
        },
      }),
    ).resolves.toBe(true)
    const workspace = dockerDeps.at(-1)!.prepareWorkspace
    const sha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: dir, encoding: 'utf8' }).trim()
    for (const index of [1, 2]) {
      const checkout = await workspace(repo, sha)
      try {
        expect(
          execFileSync('git', ['config', '--get', 'remote.origin.url'], {
            cwd: checkout,
            encoding: 'utf8',
          }).trim(),
        ).toBe(`https://github.com/${repo}.git`)
      } finally {
        await rm(checkout, { recursive: true, force: true })
      }
      expect(calls).toHaveLength(index + 1)
    }
    const [owner, name] = repo.split('/')
    expect(calls).toEqual(Array.from({ length: 3 }, () => [{ owner, name }, 'read']))
  } finally {
    server.close()
    await once(server, 'close')
  }
})

it('keeps App clone URLs out of failures when Git reports the authenticated URL', async () => {
  const { channelId, repo } = boundChannel(app)
  vi.stubEnv('SANDBOX_CHANNEL_PROVIDERS', JSON.stringify({ [channelId]: 'managed-agents' }))
  const authenticated = `https://x-access-token:app-sensitive@github.com/${repo}.git`
  vi.stubEnv('GIT_CONFIG_KEY_0', `url.${pathToFileURL(join(dir, 'missing')).href}.insteadOf`)
  vi.stubEnv('GIT_CONFIG_VALUE_0', `https://github.com/${repo}.git`)
  let requests = 0
  const failure: unknown = await start(app, {
    token: async () => {
      requests++
      return { ok: true, value: 'app-sensitive' }
    },
  }).catch((error: unknown) => error)
  expect(failure).toBeInstanceOf(Error)
  expect(String(failure)).not.toContain(authenticated)
  expect(JSON.stringify(failure)).not.toContain(authenticated)
  expect(requests).toBe(1)
})

it('records a kept sandbox that stopped, unless the thread has another one (#165)', async () => {
  const ports = sqlitePorts(openTestDb())
  const { threadSandboxes } = ports.execution
  const sandbox: ThreadSandbox = {
    ...{ conversation: 'c1', agent: 'pi', sandboxId: 'box-2', state: 'idle' },
    ...{ startedAt: 1, results: [{ at: 1, text: 'done' }] },
  }
  await threadSandboxes.put(sandbox)
  dockerDeps.length = 0
  dockerFactory(
    config,
    { ports, logger: recordingLogger().logger },
    { image: 'learnn/pi:1.4.0', credentialProxySocket: '/run/c.sock' },
    { resolveMount: async () => ({ commit: 'c', skills: [] }), workspace: async () => dir },
  )
  const { onStopped } = dockerDeps.at(-1)!
  onStopped?.('c1', 'box-1')
  onStopped?.('unknown', 'box-1')
  await new Promise(resolve => setTimeout(resolve, 10))
  expect(await threadSandboxes.get('c1')).toEqual(sandbox)
  onStopped?.('c1', 'box-2')
  await vi.waitFor(async () =>
    expect(await threadSandboxes.get('c1')).toEqual({ ...sandbox, state: 'stopped' }),
  )
})
