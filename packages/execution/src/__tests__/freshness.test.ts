import { describe, it, expect } from 'vitest'
import { FakeGitHubReadApi } from '@learnn/connectors/test-utils'
import type { RepoRef } from '@learnn/connectors'
import { checkFreshness } from '../repository-workspace/freshness.js'
import { InMemoryLocalCopy } from '../test-utils/index.js'

const repo: RepoRef = { owner: 'learnn-com', name: 'learnn-tag', branch: 'main' }

describe('checkFreshness (AC-3)', () => {
  it('is up-to-date when recorded commit == remote head', async () => {
    const local = new InMemoryLocalCopy('sha-1')
    const github = new FakeGitHubReadApi({ head: 'sha-1' })
    expect(await checkFreshness(local, github, repo)).toEqual({
      status: 'up-to-date',
      remoteHead: 'sha-1',
    })
  })

  it('is stale when recorded commit differs from remote head', async () => {
    const local = new InMemoryLocalCopy('sha-old')
    const github = new FakeGitHubReadApi({ head: 'sha-new' })
    expect(await checkFreshness(local, github, repo)).toEqual({
      status: 'stale',
      remoteHead: 'sha-new',
      recordedCommit: 'sha-old',
    })
  })

  it('is missing when there is no local copy', async () => {
    const local = new InMemoryLocalCopy(null)
    const github = new FakeGitHubReadApi({ head: 'sha-new' })
    expect(await checkFreshness(local, github, repo)).toEqual({
      status: 'missing',
      remoteHead: 'sha-new',
    })
  })

  it('is unknown when the remote head cannot be resolved (API down → AC-4 input)', async () => {
    const local = new InMemoryLocalCopy('sha-1')
    const github = new FakeGitHubReadApi({ head: 'unavailable' })
    expect(await checkFreshness(local, github, repo)).toEqual({ status: 'unknown' })
  })

  it('resolves the remote head via the GitHub API on the configured branch', async () => {
    const local = new InMemoryLocalCopy('sha-1')
    const github = new FakeGitHubReadApi({ head: 'sha-1' })
    await checkFreshness(local, github, repo)
    expect(github.headCalls).toEqual([{ repo, ref: 'main' }])
  })
})
