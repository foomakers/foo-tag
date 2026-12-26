import { execFileSync } from 'node:child_process'
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { InMemoryObjectStore } from '@learnn/integrity'
import {
  executionStore,
  integrityStore,
  openTestDb,
  runIntegrityMigrations,
} from '@learnn/storage-sqlite'
import { afterEach, expect, it } from 'vitest'
import { FakeDockerRuntime, fakeProviderProxies } from '../test-utils/index.js'
import { DockerLifecycle } from './docker-lifecycle.js'
import { DockerPiSandboxProvider } from './provider.js'

const thread = { teamId: 'T', channelId: 'C', threadTs: '1.1' }
let workspace: string
afterEach(() => rmSync(workspace, { recursive: true, force: true }))

async function start(maxBytes = 4096, outputVerified = true) {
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
  const db = openTestDb()
  runIntegrityMigrations(db)
  const { patches } = executionStore(db)
  const store = new InMemoryObjectStore()
  const reports: unknown[] = []
  const provider = new DockerPiSandboxProvider({
    ...fakeProviderProxies(),
    lifecycle: new DockerLifecycle(runtime),
    resolveMount: async () => ({ commit, skills: [] }),
    prepareWorkspace: async () => workspace,
    image: 'learnn/pi:1.4.0',
    settle: async () => ({ verified: outputVerified }),
    patches: {
      integrity: integrityStore(db),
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
    requester: { ...thread, userId: 'U' },
    thread: 'T/C/1.1',
    keep: { key: 'thread', minutes: 10 },
  })
  const finish = async () => {
    runtime.pis.get(jobId)!.settle()
    for await (const _ of provider.events(jobId)) void _
    expect(provider.kept).toBe(1)
    expect(reports).toEqual([])
    expect(store.objects.size).toBe(0)
    await provider.stop(jobId)
  }
  return { commit, runtime, finish, patches, store, reports }
}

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
    const { finish, reports, store } = await start(fault === 'oversize' ? 1 : 4096)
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
  const { finish, reports } = await start(4096, false)
  writeFileSync(join(workspace, 'edited'), 'work')
  await finish()
  expect(existsSync(workspace)).toBe(true)
  expect(reports).toMatchObject([{ target: thread, outcome: { status: 'saved' } }])
})
