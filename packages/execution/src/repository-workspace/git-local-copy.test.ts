import { describe, it, expect, afterEach } from 'vitest'
import { mkdtemp, rm, writeFile, mkdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { GitLocalCopy, PathNotInRepositoryError } from './git-local-copy.js'
import { GitCommandError, type GitResult, type GitRunner } from './git-runner.js'

/** A fake git runner recording argv and returning scripted results per sub-command. */
function fakeRunner(script: Partial<Record<string, () => GitResult>>): {
  runner: GitRunner
  calls: string[][]
} {
  const calls: string[][] = []
  const runner: GitRunner = async args => {
    calls.push(args)
    const key = args[0]!
    const make = script[key] ?? (() => ({ exitCode: 0, stdout: '', stderr: '' }))
    return make()
  }
  return { runner, calls }
}

const temps: string[] = []
afterEach(async () => {
  for (const t of temps.splice(0)) await rm(t, { recursive: true, force: true })
})
async function tmp(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'glc-'))
  temps.push(dir)
  return dir
}

const base = { cloneUrl: 'https://host/o/n.git', branch: 'main' }

describe('GitLocalCopy.open', () => {
  it('reads an absent copy as recordedCommit null (no .git)', async () => {
    const dir = await tmp()
    const { runner } = fakeRunner({})
    const copy = await GitLocalCopy.open({ ...base, dir, git: runner })
    expect(copy.recordedCommit()).toBeNull()
  })
})

describe('GitLocalCopy.refresh (AC-2)', () => {
  it('clones shallow when the copy is absent, then checks out and records the head', async () => {
    const dir = await tmp()
    const { runner, calls } = fakeRunner({
      'rev-parse': () => ({ exitCode: 0, stdout: 'sha-new\n', stderr: '' }),
    })
    const copy = await GitLocalCopy.open({ ...base, dir, git: runner })
    await copy.refresh('sha-new')
    expect(calls[0]).toEqual([
      'clone',
      '--depth',
      '1',
      '--branch',
      'main',
      '--single-branch',
      base.cloneUrl,
      dir,
    ])
    expect(calls.some(c => c[0] === 'checkout' && c.includes('sha-new'))).toBe(true)
    expect(calls.some(c => c[0] === 'fetch')).toBe(false)
    expect(copy.recordedCommit()).toBe('sha-new')
  })

  it('fetches (not clones) when a copy already exists, then checks out the new head', async () => {
    const dir = await tmp()
    await mkdir(join(dir, '.git'), { recursive: true })
    const { runner, calls } = fakeRunner({
      'rev-parse': () => ({ exitCode: 0, stdout: 'sha-old\n', stderr: '' }),
    })
    const copy = await GitLocalCopy.open({ ...base, dir, git: runner })
    expect(copy.recordedCommit()).toBe('sha-old')
    // next rev-parse (after checkout) reports the new head
    let head = 'sha-old'
    const { runner: r2, calls: c2 } = fakeRunner({
      'rev-parse': () => ({ exitCode: 0, stdout: head + '\n', stderr: '' }),
    })
    const copy2 = await GitLocalCopy.open({ ...base, dir, git: r2 })
    head = 'sha-new'
    await copy2.refresh('sha-new')
    expect(c2.some(c => c[0] === 'clone')).toBe(false)
    expect(c2[c2.findIndex(c => c[0] === 'fetch')]).toEqual([
      'fetch',
      '--depth',
      '1',
      'origin',
      'main',
    ])
    expect(copy2.recordedCommit()).toBe('sha-new')
    void calls
  })

  it('raises a GitCommandError when the clone fails — the refresh-failure input (AC-4)', async () => {
    const dir = await tmp()
    const { runner } = fakeRunner({
      clone: () => ({ exitCode: 128, stdout: '', stderr: 'auth failed' }),
    })
    const copy = await GitLocalCopy.open({ ...base, dir, git: runner })
    await expect(copy.refresh('sha-new')).rejects.toBeInstanceOf(GitCommandError)
  })
})

describe('GitLocalCopy.readFile (AC-3, AC-5)', () => {
  it('reads a file read-only from the copy', async () => {
    const dir = await tmp()
    await writeFile(join(dir, 'README.md'), '# learnn-tag', 'utf8')
    const copy = await GitLocalCopy.open({ ...base, dir, git: fakeRunner({}).runner })
    expect(await copy.readFile('README.md')).toBe('# learnn-tag')
  })

  it('maps a missing file to PathNotInRepositoryError carrying only the path (AC-5)', async () => {
    const dir = await tmp()
    const copy = await GitLocalCopy.open({ ...base, dir, git: fakeRunner({}).runner })
    await expect(copy.readFile('nope/missing.ts')).rejects.toMatchObject({
      name: 'PathNotInRepositoryError',
      path: 'nope/missing.ts',
    })
  })

  it('rejects a path that escapes the copy (traversal) without touching the fs', async () => {
    const dir = await tmp()
    const copy = await GitLocalCopy.open({ ...base, dir, git: fakeRunner({}).runner })
    await expect(copy.readFile('../../etc/passwd')).rejects.toBeInstanceOf(PathNotInRepositoryError)
  })
})
