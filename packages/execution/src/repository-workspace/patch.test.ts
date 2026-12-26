import { execFileSync } from 'node:child_process'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { InMemoryObjectStore } from '@learnn/integrity'
import { openSqliteStorage } from '@learnn/storage-sqlite'
import { afterEach, assert, beforeEach, expect, it, onTestFinished } from 'vitest'
import { DockerLifecycle } from '../docker-pi/docker-lifecycle.js'
import { DockerPiSandboxProvider } from '../docker-pi/provider.js'
import { gitWorkspace } from '../docker-pi/workspace.js'
import { captureCommand, restoreCommand } from '../managed-agents/patch.js'
import { FakeDockerRuntime, fakeProviderProxies } from '../test-utils/index.js'
import { savePatch } from './save-patch.js'

let root: string
let workspace: string
let base: string
let baseCommit: string

function git(cwd: string, ...args: string[]) {
  return execFileSync(
    'git',
    ['-c', 'user.name=Test', '-c', 'user.email=test@example.org', ...args],
    {
      cwd,
      env: { PATH: process.env.PATH, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' },
      encoding: 'utf8',
    },
  ).trim()
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'patch-'))
  base = join(root, 'base')
  workspace = join(root, 'workspace')
  git(root, 'init', '-q', '-b', 'main', base)
  writeFileSync(join(base, '.gitignore'), '*.log\ncache/\n')
  for (const path of ['a.txt', 'old', '.env', 'tracked.log'])
    writeFileSync(join(base, path), 'base\n')
  git(base, 'add', '-f', '.')
  git(base, 'commit', '-qm', 'base')
  baseCommit = git(base, 'rev-parse', 'HEAD')
  git(root, 'clone', '-q', '--no-local', base, workspace)
})

afterEach(() => rmSync(root, { recursive: true, force: true }))

async function capture() {
  const { capturePatch } = await import('./patch.js')
  return capturePatch({ workspace, gitDir: join(base, '.git'), baseCommit })
}

async function captureWith(provider: string) {
  if (provider === 'docker') return capture()
  const command = captureCommand(baseCommit, 'changes.patch', 4096)
  execFileSync('/bin/bash', ['-c', command.replace('/mnt/session/outputs', root)], {
    cwd: workspace,
    env: { PATH: process.env.PATH, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' },
  })
  const path = join(root, 'changes.patch')
  return existsSync(path) ? readFileSync(path, 'utf8') : null
}

it.each(['docker', 'managed'])(
  'honors local excludes for tracked and new files (%s)',
  async provider => {
    writeFileSync(join(workspace, '.git/info/exclude'), 'local.txt\na.txt\n')
    for (const name of ['local.txt', 'a.txt']) writeFileSync(join(workspace, name), 'private')
    expect(await captureWith(provider)).toBeNull()
    writeFileSync(join(workspace, 'keep'), 'public')
    const patch = await captureWith(provider)
    expect(patch).toContain('b/keep')
    expect(patch).not.toMatch(/local\.txt|a\.txt/)
  },
)

it.each(['docker', 'managed'])('refuses linked local excludes (%s)', async provider => {
  const exclude = join(workspace, '.git/info/exclude')
  rmSync(exclude, { force: true })
  symlinkSync(join(workspace, '.gitignore'), exclude)
  writeFileSync(join(workspace, 'local.txt'), 'private')
  await expect(captureWith(provider)).rejects.toThrow()
})

it.each(['docker', 'managed'])(
  'round-trips CRLF edits without saving a clean checkout (%s)',
  async provider => {
    writeFileSync(join(base, '.gitattributes'), '*.txt text eol=crlf\n')
    git(base, 'add', '.gitattributes')
    git(base, 'commit', '-qm', 'CRLF')
    baseCommit = git(base, 'rev-parse', 'HEAD')
    workspace = join(root, 'crlf')
    git(root, 'clone', '-q', base, workspace)
    expect(readFileSync(join(workspace, 'a.txt'), 'utf8')).toBe('base\r\n')
    expect.soft(await captureWith(provider)).toBeNull()

    writeFileSync(join(workspace, 'a.txt'), 'edited\r\n')
    const patch = await captureWith(provider)
    assert.isString(patch)
    const restored = join(root, 'restored')
    git(root, 'clone', '-q', base, restored)
    if (provider === 'docker') {
      const { applyPatch } = await import('./patch.js')
      await applyPatch(restored, patch)
    } else {
      const command = restoreCommand(baseCommit, patch).replace('/mnt/session/uploads', root)
      // A setup script can follow the restore in this same shell.
      const head = execFileSync('/bin/bash', ['-c', command + '\ngit rev-parse HEAD'], {
        cwd: restored,
        encoding: 'utf8',
      })
      expect(head.trim()).toBe(baseCommit)
    }
    expect(readFileSync(join(restored, 'a.txt'), 'utf8')).toBe('edited\r\n')
  },
)

async function restore(fault?: string) {
  writeFileSync(join(workspace, 'a.txt'), 'unsaved')
  const { ports, close } = openSqliteStorage()
  onTestFinished(close)
  const store = new InMemoryObjectStore()
  const { patches } = ports.execution
  const service = {
    ...{ integrity: ports.integrity, patches, store, retentionDays: 7, maxBytes: 4096 },
    report: async () => {},
  }
  const source = { teamId: 'T1', channelId: 'C1', repo: 'org/web' }
  const commit = fault === 'missing base' ? 'f'.repeat(40) : baseCommit
  const patch = fault === 'bad diff' ? 'not a diff' : await capture()
  const saved = await savePatch(service, { ...source, patch, baseCommit: commit, runId: 'first' })
  assert(saved.status === 'saved')
  const lookup = () => patches.get('T1', 'C1', saved.name)
  const record = await lookup()
  assert.isDefined(record)
  if (fault === 'hash mismatch') await store.put(record.objectKey, patch! + '\n')
  if (fault === 'missing object') store.objects.delete(record.objectKey)
  const before = await store.get(record.objectKey)

  git(base, 'commit', '--allow-empty', '-qm', 'new head')
  const clone = gitWorkspace({ root, cloneUrl: () => pathToFileURL(base).href })
  let dir: string
  const runtime = new FakeDockerRuntime()
  const create = runtime.create.bind(runtime)
  let mounted: unknown
  runtime.create = async args => {
    mounted = {
      commit: git(dir, 'rev-parse', 'HEAD'),
      text: readFileSync(join(dir, 'a.txt'), 'utf8'),
    }
    return create(args)
  }
  const provider = new DockerPiSandboxProvider({
    ...fakeProviderProxies(),
    patches: { ...service, now: () => (fault === 'expired' ? saved.expiresAt : Date.now()) },
    lifecycle: new DockerLifecycle(runtime),
    image: 'learnn/pi:1.4.0',
    resolveMount: async () => ({ commit: git(base, 'rev-parse', 'HEAD'), skills: [] }),
    prepareWorkspace: async (repo, sha) => {
      dir = await clone(repo, sha)
      return dir
    },
  })
  const requester = {
    teamId: fault === 'wrong team' ? 'T2' : 'T1',
    channelId: fault === 'wrong channel' ? 'C2' : 'C1',
    threadTs: '2.2',
    userId: 'U',
  }
  const start = async () => {
    const job = await provider.startJob({
      channelId: requester.channelId,
      requester,
      repo: fault === 'wrong repo' ? 'org/other' : source.repo,
      prompt: 'go',
      keep: { key: 'thread', minutes: 10 },
      patch: { name: saved.name, baseCommit: fault === 'wrong base' ? 'd'.repeat(40) : commit },
    })
    await provider.stop(job.jobId)
    return job
  }
  if (!fault) {
    expect((await start()).restored).toEqual({ state: 'new-sandbox', commit })
    expect(mounted).toEqual({ commit, text: 'unsaved' })
  } else {
    await expect(start()).rejects.toThrow()
    expect(runtime.created).toEqual([])
  }
  expect(await lookup()).toEqual(record)
  expect(await store.get(record.objectKey)).toBe(before)
}

it('applies a saved patch on a fresh clone of its base before Docker creates the container', () =>
  restore())

it.each([
  'missing base',
  'bad diff',
  'hash mismatch',
  'missing object',
  'expired',
  'wrong team',
  'wrong channel',
  'wrong repo',
  'wrong base',
])('starts no container and keeps the patch on %s', restore)

it('restores local commits, edits, deletions and new files byte-for-byte on the base', async () => {
  writeFileSync(join(workspace, 'committed'), 'local')
  git(workspace, 'add', 'committed')
  git(workspace, 'commit', '-qm', 'local')
  const text = Buffer.from([0xff, 0x61, 0x20, 0x0a])
  const binary = Buffer.from([0, 255, 128, 1])
  writeFileSync(join(workspace, 'a.txt'), text)
  writeFileSync(join(workspace, 'new file.bin'), binary)
  rmSync(join(workspace, 'old'))
  writeFileSync(join(workspace, '.env'), 'secret')
  writeFileSync(join(workspace, 'debug.log'), 'ignored')

  const patch = await capture()
  assert.isString(patch)
  const restored = join(root, 'restored')
  git(root, 'clone', '-q', base, restored)
  const { applyPatch } = await import('./patch.js')
  await applyPatch(restored, patch)
  expect(readFileSync(join(restored, 'committed'), 'utf8')).toBe('local')
  expect(readFileSync(join(restored, 'a.txt'))).toEqual(text)
  expect(readFileSync(join(restored, 'new file.bin'))).toEqual(binary)
  expect(existsSync(join(restored, 'old'))).toBe(false)
  expect(readFileSync(join(restored, '.env'), 'utf8')).toBe('base\n')
  expect(existsSync(join(restored, 'debug.log'))).toBe(false)
  await expect(applyPatch(restored, patch)).rejects.toThrow()
})

it('skips clean trees and excluded changes, including tracked files and nested .env*', async () => {
  expect(await capture()).toBeNull()
  mkdirSync(join(workspace, 'src'))
  mkdirSync(join(workspace, 'cache'))
  for (const path of ['.env', 'src/.env.local', 'src/.envrc', 'tracked.log', 'cache/build']) {
    writeFileSync(join(workspace, path), 'secret')
  }
  expect(await capture()).toBeNull()
})

it('ignores workspace git config, hooks and filters during capture', async () => {
  const marker = join(root, 'ran')
  const hook = join(workspace, '.git/hooks/post-index-change')
  writeFileSync(hook, `#!/bin/sh\ntouch "${marker}"\n`, { mode: 0o755 })
  git(workspace, 'config', 'filter.probe.clean', `touch "${marker}" && cat`)
  git(workspace, 'config', 'diff.external', `touch "${marker}"`)
  writeFileSync(join(workspace, '.gitattributes'), '*.txt filter=probe\n')
  writeFileSync(join(workspace, 'a.txt'), 'changed')
  expect(await capture()).toBeTypeOf('string')
  expect(existsSync(marker)).toBe(false)
})
