import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterEach, expect, it, onTestFinished, vi } from 'vitest'
import { FakeInstallationTokenProvider } from '@learnn/connectors/test-utils'
import type { DockerPiProviderDeps, SandboxSnapshot } from '@learnn/execution'
import { recordingLogger } from '@learnn/session/test-utils'
import type { NetworkRules } from '@learnn/shared'
import { FakeConversationPublisher, makeTestConfig } from '@learnn/shared/test-utils'
import { openSqliteStorage } from '@learnn/storage-sqlite'
import { sandboxStarts } from '../sandbox-wiring.js'

const built = vi.hoisted(() => [] as DockerPiProviderDeps[])
// The provider itself needs a Docker daemon: only what it is built with is checked here.
vi.mock('@learnn/execution', async importOriginal => {
  const actual = await importOriginal<typeof import('@learnn/execution')>()
  return {
    ...actual,
    createDockerPiFactory: (deps: DockerPiProviderDeps) => {
      built.push(deps)
      return actual.createDockerPiFactory(deps)
    },
  }
})

afterEach(() => {
  built.length = 0
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
})

it('wires patch storage and reports each save outcome only in its original thread', async () => {
  const { ports, close } = openSqliteStorage()
  onTestFinished(close)
  const publisher = new FakeConversationPublisher()
  const { provider } = sandboxStarts(
    { config: makeTestConfig({ channels: [] }), logger: recordingLogger().logger },
    ports,
    {
      isAllowed: async () => true,
      checkout: async () => ({ commit: 'a'.repeat(40), skills: { runnable: [], errors: [] } }),
      cloneUrl: async () => '',
    },
    {
      env: { PI_IMAGE: 'learnn/pi:1.4.0', PATCH_RETENTION_DAYS: '7', PATCH_MAX_BYTES: '1234' },
      githubTokens: new FakeInstallationTokenProvider({ ok: true, value: 'fixture' }),
      tell: reply => publisher.publishInThread(reply),
    },
  )
  provider('C1', 'docker-pi')
  const { patches } = built[0]!
  expect(patches).toMatchObject({ retentionDays: 7, maxBytes: 1234 })
  expect(patches?.patches).toBe(ports.execution.patches)
  expect(patches?.integrity).toBe(ports.integrity)
  const thread = { teamId: 'T1', channelId: 'C1', threadTs: '1.2' }
  const name = 'app-20261225-123456abcdef'
  await patches!.report(thread, { status: 'saved', name, expiresAt: Date.UTC(2027, 0, 1) })
  await patches!.report({ ...thread, threadTs: '2.2' }, { status: 'failed' })
  expect(publisher.replies).toMatchObject([
    { channelId: 'C1', threadTs: '1.2', text: expect.stringContaining(name) },
    { channelId: 'C1', threadTs: '2.2', text: expect.stringMatching(/not saved/i) },
  ])
  expect(publisher.replies[0]!.text).toContain('2027-01-01')
  expect(publisher.replies.every(reply => !reply.broadcast)).toBe(true)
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

it('applies the network rules of a Managed Agents start, kept in the config store and logged', async () => {
  const posts: { path: string; body: Record<string, unknown> }[] = []
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    const { pathname: path } = new URL(url)
    const body = JSON.parse(String(init.body))
    posts.push({ path, body })
    return Response.json(path === '/v1/environments' ? { ...body, id: 'env_rules' } : { id: 's1' })
  })
  const { ports } = openSqliteStorage()
  const { logger, records } = recordingLogger()
  const { provider } = sandboxStarts(
    { config: makeTestConfig(), logger },
    ports,
    {
      isAllowed: async () => true,
      checkout: async () => ({ commit: 'c', skills: { runnable: [], errors: [] } }),
      cloneUrl: async () => 'unused',
    },
    {
      env: { ANTHROPIC_AGENT_ID: 'agent', ANTHROPIC_ENVIRONMENT_ID: 'env_configured' },
      githubTokens: new FakeInstallationTokenProvider({ ok: true, value: 'fixture' }),
      continuation: { shouldYield: () => false, save: async () => {} },
    },
  )
  const network: NetworkRules = { level: 'allowlist', domains: ['github.com'] }
  const snapshot: SandboxSnapshot = {
    ...{ environmentId: 'e1', agent: 'managed-agents', provider: 'anthropic', model: 'claude-x' },
    ...{ setupScript: '', variables: [], network },
  }
  const job = { channelId: 'C1', repo: 'org/api', prompt: 'go', snapshot }
  await provider('C1', 'managed-agents').startJob(job)
  expect(posts.find(p => p.path === '/v1/sessions')?.body['environment_id']).toBe('env_rules')
  expect(await ports.config.getCloudEnvironment('e1')).toEqual({ cloudId: 'env_rules', network })
  expect(records.map(r => r.obj['event'])).toContain('sandbox.network.applied')
})
