import { execFileSync } from 'node:child_process'
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { InMemoryObjectStore } from '@learnn/integrity'
import { openSqliteStorage } from '@learnn/storage-sqlite'
import { afterEach, expect, it, onTestFinished, vi } from 'vitest'
import { dockerAgents } from '../agents/catalogue.js'
import { FakeDockerRuntime, fakeProviderProxies } from '../test-utils/index.js'
import { DockerLifecycle } from './docker-lifecycle.js'
import { DockerPiSandboxProvider } from './provider.js'

const thread = { teamId: 'T', channelId: 'C', threadTs: '1.1' }
let workspace: string
afterEach(() => {
  vi.useRealTimers()
  rmSync(workspace, { recursive: true, force: true })
})

async function start({
  maxBytes = 4096,
  outputVerified = true,
  claude = false,
  userId = 'U',
} = {}) {
  workspace = mkdtempSync(join(tmpdir(), 'patch-stop-'))
  const git = (...args: string[]) =>
    execFileSync('git', args, {
      cwd: workspace,
      env: { PATH: process.env.PATH, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' },
      encoding: 'utf8',
    }).trim()
  git('init', '-q', '--template=')
  git(
    '-c',
    'user.name=Test',
    '-c',
    'user.email=test@example.org',
    'commit',
    '--allow-empty',
    '-qm',
    'base',
  )
  const commit = git('rev-parse', 'HEAD')
  const runtime = new FakeDockerRuntime()
  const { ports, close } = openSqliteStorage()
  onTestFinished(close)
  const { patches } = ports.execution
  const agent = 'claude-code'
  if (claude)
    await ports.config.putAgent(
      { id: agent, state: 'active', default: false, image: dockerAgents[agent].image },
      undefined,
    )
  const store = new InMemoryObjectStore()
  const reports: unknown[] = []
  const provider = new DockerPiSandboxProvider({
    ...fakeProviderProxies(),
    agents: ports.config,
    maxSandboxes: 1,
    lifecycle: new DockerLifecycle(runtime),
    resolveMount: async () => ({ commit, skills: [] }),
    prepareWorkspace: async () => workspace,
    image: 'learnn/pi:1.4.0',
    settle: async () => ({ verified: outputVerified }),
    patches: {
      integrity: ports.integrity,
      patches,
      store,
      retentionDays: 7,
      maxBytes,
      report: async (target, outcome) => void reports.push({ target, outcome }),
    },
  })
  const { jobId } = await provider.startJob({
    channelId: thread.channelId,
    repo: 'org/app',
    prompt: 'go',
    ...(userId && { requester: { ...thread, userId } }),
    snapshot: claude
      ? {
          agent,
          environmentId: 'e',
          provider: 'anthropic',
          model: 'm',
          setupScript: '',
          variables: [],
        }
      : undefined,
    thread: 'T/C/1.1',
    keep: { key: 'thread', minutes: 10 },
  })
  const wait = async () => {
    runtime.pis.get(jobId)!.settle()
    for await (const _ of provider.events(jobId)) void _
    expect(provider.kept).toBe(1)
    expect(reports).toEqual([])
    expect(store.objects.size).toBe(0)
  }
  const finish = async () => {
    await wait()
    await provider.stop(jobId)
  }
  return { commit, runtime, finish, wait, patches, store, reports, provider, jobId }
}

it.each(['pi', 'pi without connectors', 'claude-code'])(
  'saves once on active stop in the original thread for %s',
  async agent => {
    const { provider, jobId, reports, store } = await start({
      claude: agent === 'claude-code',
      userId: agent === 'pi without connectors' ? '' : 'U',
    })
    writeFileSync(join(workspace, 'edit'), 'work')
    await provider.stop(jobId)
    await Array.fromAsync(provider.events(jobId))
    expect(store.objects.size).toBe(1)
    expect(reports).toMatchObject([{ target: thread, outcome: { status: 'saved' } }])
  },
)

it.each(['idle timer', 'runner stop', 'sandbox cap'])(
  'saves a waiting workspace exactly once on %s',
  async reason => {
    const { provider, wait, reports, store } = await start()
    writeFileSync(join(workspace, 'edit'), 'work')
    if (reason === 'idle timer') vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    await wait()
    if (reason === 'idle timer') {
      await vi.advanceTimersByTimeAsync(10 * 60_000)
      vi.useRealTimers()
      await vi.waitFor(() => expect(existsSync(workspace)).toBe(false))
    } else if (reason === 'sandbox cap') {
      const next = await provider.startJob({ channelId: 'other', repo: 'org/app', prompt: 'go' })
      await provider.stop(next.jobId)
    } else await provider.stopWaiting('thread')
    expect(provider.kept).toBe(0)
    await provider.stopWaiting('thread')
    expect(store.objects.size).toBe(1)
    expect(reports).toMatchObject([{ target: thread, outcome: { status: 'saved' } }])
  },
)

it('saves once on removal using the pre-mount base even if the sandbox overwrote git objects', async () => {
  const { commit, runtime, finish, patches, store, reports } = await start()
  const object = join(workspace, '.git/objects', commit.slice(0, 2), commit.slice(2))
  chmodSync(object, 0o600)
  writeFileSync(object, 'corrupt')
  writeFileSync(join(workspace, 'edited'), 'work')
  const duringSave: unknown[] = []
  store.put = async (key, body) => {
    duringSave.push({ running: runtime.running, exists: existsSync(workspace) })
    store.objects.set(key, body)
  }
  await finish()
  expect(duringSave).toEqual([{ running: [], exists: true }])
  expect(reports).toMatchObject([{ target: thread, outcome: { status: 'saved' } }])
  const [{ outcome }] = reports as [{ outcome: { name: string; expiresAt: number } }]
  expect(await patches.get(thread.teamId, thread.channelId, outcome.name)).toMatchObject({
    repo: 'org/app',
    baseCommit: commit,
    expiresAt: outcome.expiresAt,
  })
  expect(existsSync(workspace)).toBe(false)
})

it('removes a clean workspace without a message or upload', async () => {
  const { finish, reports, store } = await start()
  await finish()
  expect(existsSync(workspace)).toBe(false)
  expect(reports).toEqual([])
  expect(store.objects.size).toBe(0)
})

it.each(['oversize', 'failed upload'])(
  'keeps changes despite verified job output on %s',
  async fault => {
    const { finish, reports, store } = await start({ maxBytes: fault === 'oversize' ? 1 : 4096 })
    if (fault === 'failed upload')
      store.put = async () => {
        throw new Error('unavailable')
      }
    const file = join(workspace, 'edited')
    writeFileSync(file, 'work')
    await finish()
    expect(existsSync(workspace)).toBe(true)
    expect(readFileSync(file, 'utf8')).toBe('work')
    expect(store.objects.size).toBe(0)
    expect(reports).toMatchObject([{ target: thread, outcome: { status: 'failed' } }])
  },
)

it('still saves a patch when unsaved job output requires keeping the workspace', async () => {
  const { finish, reports } = await start({ outputVerified: false })
  writeFileSync(join(workspace, 'edited'), 'work')
  await finish()
  expect(existsSync(workspace)).toBe(true)
  expect(reports).toMatchObject([{ target: thread, outcome: { status: 'saved' } }])
})
