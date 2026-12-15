import { describe, it, expect } from 'vitest'
import { FakeGitHubBacklogApi } from '@learnn/connectors/test-utils'
import type { BacklogIssue, RepoRef } from '@learnn/connectors'
import { answerBacklog, isBacklogQuestion, parseBacklogQuery } from '../backlog.js'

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
  {
    number: 9,
    identifier: '9',
    title: 'Bot replies to a mention',
    state: 'open',
    labels: ['P0'],
    url: 'u9',
  },
  { number: 5, identifier: '5', title: 'Old thing', state: 'closed', labels: ['P2'], url: 'u5' },
]

describe('isBacklogQuestion', () => {
  it('recognizes backlog topics and issue references', () => {
    expect(isBacklogQuestion('what are the open issues?')).toBe(true)
    expect(isBacklogQuestion('status of #12')).toBe(true)
    expect(isBacklogQuestion('show the backlog')).toBe(true)
    expect(isBacklogQuestion('hi there')).toBe(false)
  })
})

describe('parseBacklogQuery', () => {
  it('extracts a specific issue number', () => {
    expect(parseBacklogQuery('status of #12').issueNumber).toBe(12)
    expect(parseBacklogQuery('what about issue 7').issueNumber).toBe(7)
  })

  it('extracts state and priority labels, defaulting to open', () => {
    expect(parseBacklogQuery('open P0 stories')).toMatchObject({ state: 'open', labels: ['P0'] })
    expect(parseBacklogQuery('closed issues').state).toBe('closed')
    expect(parseBacklogQuery('all tickets').state).toBe('all')
    expect(parseBacklogQuery('list issues').state).toBe('open')
  })

  it('flags a write/sandbox request without matching plain reads', () => {
    expect(parseBacklogQuery('create an issue for this').write).toBe(true)
    expect(parseBacklogQuery('close #12 for me').write).toBe(true)
    expect(parseBacklogQuery('show closed issues').write).toBe(false)
    expect(parseBacklogQuery('open P0 stories').write).toBe(false)
  })
})

describe('answerBacklog', () => {
  it('lists matching issues grounded in connector data (AC-1, AC-2)', async () => {
    const backlog = new FakeGitHubBacklogApi({ issues })
    const text = await answerBacklog(
      { backlog, repo, botName },
      parseBacklogQuery('open P0 stories'),
    )
    expect(text).toContain('Found 2 open P0 issues:')
    expect(text).toContain('#12 — Answer about the backlog (open)')
    expect(text).toContain('#9 — Bot replies to a mention (open)')
    expect(text).not.toContain('#5')
    expect(backlog.listCalls[0].filter).toEqual({ state: 'open', labels: ['P0'] })
  })

  it('answers a specific issue by number with title and status (AC-2)', async () => {
    const backlog = new FakeGitHubBacklogApi({ issues })
    const text = await answerBacklog({ backlog, repo, botName }, parseBacklogQuery('status of #12'))
    expect(text).toBe('#12 — Answer about the backlog (open) [P0]')
  })

  it('states that nothing matched rather than fabricating (AC-3)', async () => {
    const backlog = new FakeGitHubBacklogApi({ issues: [] })
    const listText = await answerBacklog(
      { backlog, repo, botName },
      parseBacklogQuery('open P1 stories'),
    )
    expect(listText).toBe('No matching issues found in learnn-com/learnn-tag.')
    const missText = await answerBacklog(
      { backlog, repo, botName },
      parseBacklogQuery('status of #999'),
    )
    expect(missText).toBe('No issue #999 found in learnn-com/learnn-tag.')
  })

  it('declines the write/sandbox part but still answers the read-only portion (AC-4)', async () => {
    const backlog = new FakeGitHubBacklogApi({ issues })
    const text = await answerBacklog(
      { backlog, repo, botName },
      parseBacklogQuery('create an issue and show me the open P0 stories'),
    )
    expect(text).toContain("writes and sandbox actions aren't available yet")
    expect(text).toContain('#12 — Answer about the backlog (open)')
  })

  it('reports an outage without fabricating items (edge case)', async () => {
    const backlog = new FakeGitHubBacklogApi({ unavailable: true })
    const listText = await answerBacklog(
      { backlog, repo, botName },
      parseBacklogQuery('open issues'),
    )
    expect(listText).toBe("learnn-tag couldn't reach the backlog right now. Please try again.")
    const oneText = await answerBacklog(
      { backlog, repo, botName },
      parseBacklogQuery('status of #12'),
    )
    expect(oneText).toContain("couldn't reach the backlog")
  })

  it('caps a large result set and notes how many more (boundary)', async () => {
    const many: BacklogIssue[] = Array.from({ length: 20 }, (_, i) => ({
      number: i + 1,
      title: `Issue ${i + 1}`,
      state: 'open',
      labels: [],
      url: `u${i + 1}`,
    }))
    const backlog = new FakeGitHubBacklogApi({ issues: many })
    const text = await answerBacklog({ backlog, repo, botName }, parseBacklogQuery('open issues'))
    expect(text).toContain('Found 20 open issues:')
    expect(text).toContain('…and 5 more.')
    expect(text.split('\n').filter(l => l.startsWith('• '))).toHaveLength(15)
  })
})
