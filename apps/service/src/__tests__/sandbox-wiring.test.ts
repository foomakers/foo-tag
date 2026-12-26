import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterEach, expect, it, onTestFinished, vi } from 'vitest'
import { FakeInstallationTokenProvider } from '@learnn/connectors/test-utils'
import { createModelProxy, type DockerPiProviderDeps } from '@learnn/execution'
import { recordingLogger } from '@learnn/session/test-utils'
import { InMemorySecrets, makeTestConfig } from '@learnn/shared/test-utils'
import { openSqliteStorage } from '@learnn/storage-sqlite'
import { sandboxStarts } from '../sandbox-wiring.js'

const built = vi.hoisted(() => [] as DockerPiProviderDeps[])
// The provider itself needs a Docker daemon: only what it is built with is checked here.
vi.mock('@learnn/execution', async importOriginal => {
  const actual = await importOriginal<typeof import('@learnn/execution')>()
  return {
    ...actual,
    // Inspect the real proxy's injected transport without opening its Unix socket.
    createModelProxy: vi.fn(actual.createModelProxy),
    createDockerPiFactory: (deps: DockerPiProviderDeps) => {
      built.push(deps)
      return actual.createDockerPiFactory(deps)
    },
  }
})

it('plans and wires a Go environment only with an injected transport and an active subscription (#170)', async () => {
  const { ports, close } = openSqliteStorage()
  onTestFinished(close)
  const secrets = new InMemorySecrets()
  const model = 'minimax-m3'
  const keyRef = await secrets.put('provider/opencode-go', 'fixture-only')
  const subscription = {
    id: 'opencode-go' as const,
    models: [model],
    keyRef,
    keyHint: 'only',
    on: true,
  }
  const binding = { agent: 'pi', provider: subscription.id, model } as const
  await ports.config.putEnvironment({
    ...binding,
    id: 'go',
    name: 'Go',
    variables: [],
    setupScript: '',
  })
  await ports.config.setOrgDefaultEnvironment('go')
  await ports.config.saveSubscription(subscription)
  const start = (openCodeGoTransport?: typeof fetch) =>
    sandboxStarts(
      { config: makeTestConfig({ channels: [] }), logger: recordingLogger().logger },
      ports,
      {
        isAllowed: async () => false,
        checkout: async () => {
          throw new Error('unexpected checkout')
        },
        cloneUrl: async () => '',
      },
      {
        env: { PI_IMAGE: 'learnn/pi:1.4.0' },
        githubTokens: new FakeInstallationTokenProvider({ ok: true, value: 'fixture' }),
        secrets,
        ...(openCodeGoTransport && { openCodeGoTransport }),
      },
    )
  const thread = { teamId: 'T1', channelId: 'C1', threadTs: '1.0' }
  const refused = { ok: false, refusal: { field: 'provider', value: subscription.id } }
  expect(await start().planner.plan(thread)).toMatchObject(refused)
  const transport: typeof fetch = async () => {
    throw new Error('unexpected provider call')
  }
  const { planner, provider } = start(transport)
  expect(await planner.plan(thread)).toMatchObject({
    ok: true,
    provider: 'docker-pi',
    snapshot: binding,
  })
  provider(thread.channelId, 'docker-pi')
  expect(vi.mocked(createModelProxy).mock.lastCall?.[0].openCodeGo?.transport).toBe(transport)
  await ports.config.saveSubscription({ ...subscription, on: false })
  expect(await planner.plan(thread)).toMatchObject(refused)
})

afterEach(() => {
  built.length = 0
  vi.unstubAllEnvs()
})

it('mounts a repository other than the local checkout from its own clone, unless unbound', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'sw-'))
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }))
  const git = (...args: string[]) =>
    execFileSync('git', ['-c', 'user.name=T', '-c', 'user.email=t@t', ...args], {
      cwd: dir,
      encoding: 'utf8',
    }).trim()
  git('init', '-b', 'trunk')
  git('commit', '--allow-empty', '-m', 'init')
  vi.stubEnv('GIT_ALLOW_PROTOCOL', 'file')

  const { ports } = openSqliteStorage()
  const { provider } = sandboxStarts(
    { config: makeTestConfig(), logger: recordingLogger().logger },
    ports,
    {
      isAllowed: async repo => {
        if (repo === 'org/unknown') throw new Error('store down')
        return repo === 'org/api'
      },
      checkout: () => Promise.reject(new Error('Checkout does not match the bound repository')),
      cloneUrl: async () => pathToFileURL(dir).href,
    },
    {
      env: { PI_IMAGE: 'learnn/pi:1.4.0' },
      githubTokens: new FakeInstallationTokenProvider({ ok: true, value: 'fixture' }),
    },
  )
  provider('C1', 'docker-pi')
  const [deps] = built
  expect(await deps?.resolveMount('org/api')).toEqual({
    commit: git('rev-parse', 'HEAD'),
    skills: [],
  })
  await expect(deps?.resolveMount('org/unbound')).rejects.toThrow('Unbound repository')
  await expect(deps?.resolveMount('org/unknown')).rejects.toThrow('store down')
  // The clone takes the repository's own default branch.
  const workspace = await deps!.prepareWorkspace('org/api', git('rev-parse', 'HEAD'))
  onTestFinished(() => rmSync(workspace, { recursive: true, force: true }))
  expect(
    execFileSync('git', ['rev-parse', 'HEAD'], { cwd: workspace, encoding: 'utf8' }).trim(),
  ).toBe(git('rev-parse', 'HEAD'))
})
