import { describe, it, expect } from 'vitest'
import { FakeGitHubReadApi } from '@learnn/connectors/test-utils'
import type { RepoRef } from '@learnn/connectors'
import { groundFromLocalCopy, composeLocalCopyReply } from './ground-local-copy.js'
import { PathNotInRepositoryError } from './git-local-copy.js'
import { CANNOT_GROUND } from '../coordinator/reply.js'
import { InMemoryLocalCopy } from '../test-utils/index.js'
import type { LocalCopy } from './local-copy.js'

const repo: RepoRef = { owner: 'learnn-com', name: 'learnn-tag', branch: 'main' }

/** A local copy whose refresh always fails — stands in for a clone/pull failure (AC-4). */
class RefreshFailingLocalCopy implements LocalCopy {
  constructor(private commit: string | null) {}
  recordedCommit(): string | null {
    return this.commit
  }
  async refresh(): Promise<void> {
    throw new Error('git clone failed')
  }
  async readFile(path: string): Promise<string> {
    throw new PathNotInRepositoryError(path)
  }
}

describe('groundFromLocalCopy', () => {
  it('up-to-date copy: reads directly, no refresh, cites files (AC-1)', async () => {
    const local = new InMemoryLocalCopy('sha-1', { 'README.md': '# learnn-tag' })
    const github = new FakeGitHubReadApi({ head: 'sha-1' })
    const result = await groundFromLocalCopy({ local, github }, repo, ['README.md'])
    expect(result.source).toBe('local-current')
    expect(result.files).toEqual([{ path: 'README.md', content: '# learnn-tag' }])
    expect(local.refreshes).toEqual([])
    expect(result.missing).toEqual([])
  })

  it('missing copy: clones/refreshes at the remote head before reading (AC-2)', async () => {
    const local = new InMemoryLocalCopy(null, { 'README.md': '# cloned' })
    const github = new FakeGitHubReadApi({ head: 'sha-new' })
    const result = await groundFromLocalCopy({ local, github }, repo, ['README.md'])
    expect(local.refreshes).toEqual(['sha-new'])
    expect(result.source).toBe('refreshed')
    expect(result.files).toEqual([{ path: 'README.md', content: '# cloned' }])
  })

  it('stale copy: refreshes at the remote head before reading (AC-2)', async () => {
    const local = new InMemoryLocalCopy('sha-old', { 'README.md': '# updated' })
    const github = new FakeGitHubReadApi({ head: 'sha-new' })
    const result = await groundFromLocalCopy({ local, github }, repo, ['README.md'])
    expect(local.refreshes).toEqual(['sha-new'])
    expect(result.source).toBe('refreshed')
  })

  it('refresh fails: grounds nothing — no stale or fabricated answer (AC-4)', async () => {
    const local = new RefreshFailingLocalCopy('sha-old')
    const github = new FakeGitHubReadApi({ head: 'sha-new' })
    const result = await groundFromLocalCopy({ local, github }, repo, ['README.md'])
    expect(result).toEqual({
      source: 'none',
      files: [],
      missing: [],
      grounded: false,
      reason: 'refresh-failed',
    })
  })

  it('remote head unresolved, no copy: grounds nothing (AC-4)', async () => {
    const local = new InMemoryLocalCopy(null)
    const github = new FakeGitHubReadApi({ head: 'unavailable' })
    const result = await groundFromLocalCopy({ local, github }, repo, ['README.md'])
    expect(result).toEqual({
      source: 'none',
      files: [],
      missing: [],
      grounded: false,
      reason: 'head-unavailable',
    })
  })

  it('remote head unresolved, copy present: uses it marked unconfirmed (AC-4)', async () => {
    const local = new InMemoryLocalCopy('sha-old', { 'README.md': '# usable' })
    const github = new FakeGitHubReadApi({ head: 'unavailable' })
    const result = await groundFromLocalCopy({ local, github }, repo, ['README.md'])
    expect(result.source).toBe('local-unconfirmed')
    expect(result.files).toEqual([{ path: 'README.md', content: '# usable' }])
    expect(local.refreshes).toEqual([])
  })

  it('non-existent path: partitioned as missing, found files still read (AC-5)', async () => {
    const local = new InMemoryLocalCopy('sha-1', { 'README.md': '# ok' })
    const github = new FakeGitHubReadApi({ head: 'sha-1' })
    const result = await groundFromLocalCopy({ local, github }, repo, [
      'README.md',
      'does/not/exist.ts',
    ])
    expect(result.files).toEqual([{ path: 'README.md', content: '# ok' }])
    expect(result.missing).toEqual(['does/not/exist.ts'])
    expect(result.grounded).toBe(true)
  })
})

describe('composeLocalCopyReply', () => {
  it('cites files and states the source on a grounded result (AC-1)', () => {
    const reply = composeLocalCopyReply('Here is what the code does.', {
      source: 'local-current',
      files: [{ path: 'README.md', content: '#' }],
      missing: [],
      grounded: true,
    })
    expect(reply).toContain('Sources: README.md')
    expect(reply).toContain('up to date')
  })

  it('notes a not-found path gracefully alongside the citation (AC-5)', () => {
    const reply = composeLocalCopyReply('Answer.', {
      source: 'refreshed',
      files: [{ path: 'README.md', content: '#' }],
      missing: ['ghost.ts'],
      grounded: true,
    })
    expect(reply).toContain('Sources: README.md')
    expect(reply).toContain('Not in the repository: ghost.ts')
    expect(reply).not.toContain('Error')
  })

  it('states honest inability when nothing could be grounded (AC-4)', () => {
    const reply = composeLocalCopyReply('Answer.', {
      source: 'none',
      files: [],
      missing: [],
      grounded: false,
      reason: 'refresh-failed',
    })
    expect(reply).toBe(CANNOT_GROUND)
  })
})
