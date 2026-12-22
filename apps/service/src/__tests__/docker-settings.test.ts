import { execFileSync } from 'node:child_process'
import { once } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest'
import { buildCreateArgs, type DockerPiProviderDeps } from '@learnn/execution'
import { recordingLogger, RecordingPublisher } from '@learnn/session/test-utils'
import { makeTestConfig, boundChannel } from '@learnn/shared/test-utils'
import { startCommands } from '../skills.js'
import { openTestDb, sqlitePorts } from '@learnn/storage-sqlite'

const dockerDeps = vi.hoisted(() => [] as DockerPiProviderDeps[])
vi.mock('@learnn/execution', async importOriginal => {
  const actual = await importOriginal<typeof import('@learnn/execution')>()
  return {
    ...actual,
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

async function start() {
  const db = openTestDb()
  try {
    const result = await startCommands({
      config,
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
    await expect(start()).resolves.toBe(true)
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
