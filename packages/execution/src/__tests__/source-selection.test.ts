import { describe, it, expect } from 'vitest'
import { FakeGitHubReadApi } from '@learnn/connectors/test-utils'
import type { RepoRef } from '@learnn/connectors'
import { selectAndRead } from '../repository-workspace/source-selection.js'
import { InMemoryLocalCopy } from '../test-utils/index.js'

const repo: RepoRef = { owner: 'learnn-com', name: 'learnn-tag', branch: 'main' }
const paths = ['src/a.ts']

describe('selectAndRead source selection', () => {
  it('up-to-date → reads the local copy directly, no refresh (AC-1)', async () => {
    const local = new InMemoryLocalCopy('sha-1', { 'src/a.ts': 'local content' })
    const github = new FakeGitHubReadApi({ head: 'sha-1' })
    const result = await selectAndRead({ local, github }, repo, paths)
    expect(result).toEqual({
      source: 'local-current',
      grounded: true,
      files: [{ path: 'src/a.ts', content: 'local content' }],
    })
    expect(local.refreshes).toEqual([])
    expect(github.fileReads).toEqual([])
  })

  it('stale → refreshes the local copy then reads it (AC-2)', async () => {
    const local = new InMemoryLocalCopy('sha-old', { 'src/a.ts': 'fresh content' })
    const github = new FakeGitHubReadApi({ head: 'sha-new' })
    const result = await selectAndRead({ local, github }, repo, paths)
    expect(result.source).toBe('refreshed')
    expect(result.grounded).toBe(true)
    expect(local.refreshes).toEqual(['sha-new'])
    expect(result.files).toEqual([{ path: 'src/a.ts', content: 'fresh content' }])
  })

  it('missing local copy → reads via the GitHub API at the remote head (AC-2)', async () => {
    const local = new InMemoryLocalCopy(null)
    const github = new FakeGitHubReadApi({ head: 'sha-new', files: { 'src/a.ts': 'api content' } })
    const result = await selectAndRead({ local, github }, repo, paths)
    expect(result.source).toBe('github-api')
    expect(result.grounded).toBe(true)
    expect(result.files).toEqual([{ path: 'src/a.ts', content: 'api content' }])
    expect(github.fileReads).toEqual([{ path: 'src/a.ts', ref: 'sha-new' }])
  })

  it('API down with a local copy present → uses local, freshness unconfirmed (AC-4)', async () => {
    const local = new InMemoryLocalCopy('sha-old', { 'src/a.ts': 'stale-but-usable' })
    const github = new FakeGitHubReadApi({ head: 'unavailable' })
    const result = await selectAndRead({ local, github }, repo, paths)
    expect(result.source).toBe('local-unconfirmed')
    expect(result.grounded).toBe(true)
    expect(local.refreshes).toEqual([])
    expect(result.files).toEqual([{ path: 'src/a.ts', content: 'stale-but-usable' }])
  })

  it('API down and no local copy → no usable source (AC-4)', async () => {
    const local = new InMemoryLocalCopy(null)
    const github = new FakeGitHubReadApi({ head: 'unavailable' })
    const result = await selectAndRead({ local, github }, repo, paths)
    expect(result).toEqual({ source: 'none', files: [], grounded: false })
  })

  it('missing local copy and API read fails → no usable source (AC-4)', async () => {
    const local = new InMemoryLocalCopy(null)
    const github = new FakeGitHubReadApi({ head: 'sha-new', files: {} })
    const result = await selectAndRead({ local, github }, repo, paths)
    expect(result).toEqual({ source: 'none', files: [], grounded: false })
  })
})
