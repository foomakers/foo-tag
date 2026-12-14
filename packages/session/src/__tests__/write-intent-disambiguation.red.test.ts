import { describe, it, expect } from 'vitest'
import { FakeGitHubBacklogApi } from '@learnn/connectors/test-utils'
import type { BacklogIssue, RepoRef } from '@learnn/connectors'
import { answerBacklog, parseBacklogQuery } from '../backlog.js'

// r1-1 (contract gap of r1-g1): the g1 fix for r0-4 dropped 'update'/'updating'/'run'
// from WRITE_INTENT entirely instead of disambiguating them, so genuine write requests
// phrased with those verbs now escape the AC-4 decline. The sealed g1 controls
// (create/close/plain-read) never guarded the 'update'/'updating'/'run' write
// equivalence class. 'update' and 'updating' are DISTINCT grammar tokens under the
// producer's word-boundary matching (\bupdate\b matches 'update' but NOT 'updating'),
// so the gerund form needs its own discriminating witness (r1-g1-rev2-v1). These
// witnesses are RED at the unfixed base (those phrasings parse write:false); the
// controls keep the read-direction narrowing (w-3) green.
const repo: RepoRef = { owner: 'learnn-com', name: 'learnn-tag' }
const botName = 'learnn-tag'
const issues: BacklogIssue[] = [
  {
    number: 12,
    identifier: '12',
    title: 'Answer about the backlog',
    state: 'open',
    labels: ['P0'],
    url: 'u12',
  },
]

describe('parseBacklogQuery write-intent disambiguation (r1-1)', () => {
  it('r1-g1-rev2-w1: "update #12 to closed" is a genuine write (write:true)', () => {
    expect(parseBacklogQuery('update #12 to closed').write).toBe(true)
  })

  it('r1-g1-rev2-w2: "update issue #12 to closed" is a genuine write (write:true)', () => {
    expect(parseBacklogQuery('update issue #12 to closed').write).toBe(true)
  })

  it('r1-g1-rev2-w3: "run the migration on #3" is a genuine write (write:true)', () => {
    expect(parseBacklogQuery('run the migration on #3').write).toBe(true)
  })

  it('r1-g1-rev2-w4: "updating #12 to closed" is a genuine write (write:true)', () => {
    expect(parseBacklogQuery('updating #12 to closed').write).toBe(true)
  })

  it('r1-g1-rev2-c1: "update me on open issues" stays a plain read (write:false)', () => {
    expect(parseBacklogQuery('update me on open issues').write).toBe(false)
  })

  it('r1-g1-rev2-c2: "run through the open P0 issues" stays a plain read (write:false)', () => {
    expect(parseBacklogQuery('run through the open P0 issues').write).toBe(false)
  })
})

describe('answerBacklog declines the update write part (r1-1, AC-4)', () => {
  it('r1-g1-rev2-i1: "update #12 to closed" reply is prefixed with the decline note', async () => {
    const backlog = new FakeGitHubBacklogApi({ issues })
    const text = await answerBacklog(
      { backlog, repo, botName },
      parseBacklogQuery('update #12 to closed'),
    )
    expect(text).toContain("writes and sandbox actions aren't available yet")
    expect(text).toContain('#12 — Answer about the backlog')
  })

  it('r1-g1-rev2-i2: "updating #12 to closed" reply is prefixed with the decline note', async () => {
    const backlog = new FakeGitHubBacklogApi({ issues })
    const text = await answerBacklog(
      { backlog, repo, botName },
      parseBacklogQuery('updating #12 to closed'),
    )
    expect(text).toContain("writes and sandbox actions aren't available yet")
    expect(text).toContain('#12 — Answer about the backlog')
  })
})
