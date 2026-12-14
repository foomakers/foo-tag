import { describe, it, expect } from 'vitest'
import { FakeGitHubBacklogApi } from '@learnn/connectors/test-utils'
import type { BacklogIssue, RepoRef } from '@learnn/connectors'
import { answerBacklog, parseBacklogQuery } from '../backlog.js'

// r1-2 (NEW, introduced by r1-g1-rev2): the disambiguation rule
//   write = WRITE_INTENT || (AMBIGUOUS_WRITE && ISSUE_REF)
// flips write:true for ANY message pairing the NOUN 'update' (or 'run') with an
// issue ref, regardless of whether a mutation is actually requested. So pure READS
// that merely mention 'update'/'run' + an issue ref ('give me an update on #12',
// 'give me a run-down on #12') now parse write:true and get the misleading
// DECLINE_WRITE note — the same misleading-decline-on-a-read class r0-4 raised,
// re-introduced for the issue-ref subset. At base b334d10 these phrasings parse
// write:true (RED). The controls keep the genuine-write disambiguation (w-4) and the
// read-direction narrowing (w-3) green: the fix must tighten the rule, not revert it.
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

describe('parseBacklogQuery issue-ref read-noun is not a write (r1-2)', () => {
  it('r2-g1-w1: "give me an update on #12" is a plain read (write:false)', () => {
    expect(parseBacklogQuery('give me an update on #12').write).toBe(false)
  })

  it('r2-g1-w2: "any update on #12?" is a plain read (write:false)', () => {
    expect(parseBacklogQuery('any update on #12?').write).toBe(false)
  })

  it('r2-g1-w3: "update me on issue 12" is a plain read (write:false)', () => {
    expect(parseBacklogQuery('update me on issue 12').write).toBe(false)
  })

  it('r2-g1-w-run-read-noun: "give me a run-down on #12" is a plain read (write:false)', () => {
    expect(parseBacklogQuery('give me a run-down on #12').write).toBe(false)
  })

  it('r2-g1-c1: "update #12 to closed" stays a genuine write (write:true)', () => {
    expect(parseBacklogQuery('update #12 to closed').write).toBe(true)
  })

  it('r2-g1-c2: "updating #12 to closed" stays a genuine write (write:true)', () => {
    expect(parseBacklogQuery('updating #12 to closed').write).toBe(true)
  })

  it('r2-g1-c3: "run the migration on #3" stays a genuine write (write:true)', () => {
    expect(parseBacklogQuery('run the migration on #3').write).toBe(true)
  })

  it('r2-g1-c4: "update me on open issues" stays a plain read (write:false)', () => {
    expect(parseBacklogQuery('update me on open issues').write).toBe(false)
  })
})

describe('answerBacklog does not decline an issue-ref read (r1-2, AC-4)', () => {
  it('r2-g1-i1: "give me an update on #12" is answered without the decline note', async () => {
    const backlog = new FakeGitHubBacklogApi({ issues })
    const text = await answerBacklog(
      { backlog, repo, botName },
      parseBacklogQuery('give me an update on #12'),
    )
    expect(text).not.toContain("writes and sandbox actions aren't available yet")
    expect(text).toContain('#12 — Answer about the backlog')
  })
})
