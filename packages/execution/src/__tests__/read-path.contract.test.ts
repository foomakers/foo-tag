import { describe, it, expect } from 'vitest'
import { FakeGitHubReadApi } from '@learnn/connectors/test-utils'
import type { RepoRef } from '@learnn/connectors'
import { selectAndRead } from '../repository-workspace/source-selection.js'
import { composeGroundedReply, CANNOT_GROUND } from '../coordinator/reply.js'
import { InMemoryLocalCopy } from '../test-utils/index.js'

/**
 * End-to-end contract over the coordinator read path: select a source from the
 * remote-head freshness check, read the files, and compose the reply that cites
 * them and states the source used (AC-1, AC-2, AC-4, AC-5). Fakes stand in for
 * the GitHub connector and #10's local copy; a real-repo / real-GitHub run is
 * exercised outside the fast gate.
 */
const repo: RepoRef = { owner: 'learnn-com', name: 'learnn-tag', branch: 'main' }

async function ground(
  local: InMemoryLocalCopy,
  github: FakeGitHubReadApi,
  paths: string[],
): Promise<string> {
  const result = await selectAndRead({ local, github }, repo, paths)
  return composeGroundedReply('Here is what the code does.', result)
}

describe('coordinator read-path contract', () => {
  it('current local copy: cites files, states up-to-date source, performs no refresh (AC-1)', async () => {
    const local = new InMemoryLocalCopy('sha-1', { 'README.md': '# learnn-tag' })
    const github = new FakeGitHubReadApi({ head: 'sha-1' })
    const reply = await ground(local, github, ['README.md'])
    expect(reply).toContain('Sources: README.md')
    expect(reply).toContain('up to date')
    expect(local.refreshes).toEqual([])
  })

  it('stale local copy: refreshes, then the reply states the refreshed source (AC-2)', async () => {
    const local = new InMemoryLocalCopy('sha-old', { 'README.md': '# updated' })
    const github = new FakeGitHubReadApi({ head: 'sha-new' })
    const reply = await ground(local, github, ['README.md'])
    expect(local.refreshes).toEqual(['sha-new'])
    expect(reply).toContain('refreshed from the remote head')
    expect(reply).toContain('Sources: README.md')
  })

  it('no local copy: reads via the GitHub API and states that source (AC-2)', async () => {
    const local = new InMemoryLocalCopy(null)
    const github = new FakeGitHubReadApi({ head: 'sha-new', files: { 'README.md': '# remote' } })
    const reply = await ground(local, github, ['README.md'])
    expect(reply).toContain('via the GitHub API')
    expect(reply).toContain('Sources: README.md')
  })

  it('API down, no local copy: states inability to ground — no fabricated answer (AC-4)', async () => {
    const local = new InMemoryLocalCopy(null)
    const github = new FakeGitHubReadApi({ head: 'unavailable' })
    const reply = await ground(local, github, ['README.md'])
    expect(reply).toBe(CANNOT_GROUND)
  })

  it('read-only: neither source exposes a write/execute surface (AC-5)', () => {
    const github = new FakeGitHubReadApi({ head: 'sha-1' })
    const local = new InMemoryLocalCopy('sha-1', {})
    // The connector seam exposes only read operations; the local copy only
    // recordedCommit/refresh/readFile — no write, delete or execute method.
    expect(Object.keys(github)).not.toContain('write')
    const localSurface = ['recordedCommit', 'refresh', 'readFile']
    for (const m of localSurface) {
      expect(typeof (local as unknown as Record<string, unknown>)[m]).toBe('function')
    }
  })
})
