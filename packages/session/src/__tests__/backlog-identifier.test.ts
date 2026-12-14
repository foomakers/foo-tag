import { describe, expect, it } from 'vitest'
import { FakeGitHubBacklogApi } from '@learnn/connectors/test-utils'
import type { BacklogIssue, RepoRef } from '@learnn/connectors'
import { answerBacklog, isBacklogQuestion, parseBacklogQuery } from '../backlog.js'

const repo: RepoRef = { owner: 'learnn', name: 'learnn-tag' }
const linear: BacklogIssue[] = [
  {
    number: 123,
    identifier: 'ENG-123',
    title: 'Fix login',
    state: 'open',
    labels: ['bug'],
    url: 'u',
  },
]
const deps = (issues: BacklogIssue[]) => ({
  backlog: new FakeGitHubBacklogApi({ issues }),
  repo,
  botName: 'bot',
})

describe('identifier-aware backlog', () => {
  it('parses a Linear identifier as a single-issue query', () => {
    expect(parseBacklogQuery('what is ENG-123?').issueNumber).toBe('ENG-123')
    expect(isBacklogQuestion('what is ENG-123?')).toBe(true)
  })

  it('does not treat priority labels as identifiers', () => {
    expect(parseBacklogQuery('open P0 bugs').issueNumber).toBeUndefined()
  })

  it('keeps the bare-number path numeric', () => {
    expect(parseBacklogQuery('status of #12').issueNumber).toBe(12)
  })

  it('renders the native identifier for a single issue and a listing', async () => {
    const single = await answerBacklog(deps(linear), parseBacklogQuery('tell me about ENG-123'))
    expect(single).toBe('ENG-123 — Fix login (open) [bug]')
    const list = await answerBacklog(deps(linear), parseBacklogQuery('open issues'))
    expect(list).toContain('• ENG-123 — Fix login (open)')
  })

  it('reports an unknown identifier plainly', async () => {
    expect(await answerBacklog(deps([]), parseBacklogQuery('what is ENG-9?'))).toBe(
      'No issue ENG-9 found in learnn/learnn-tag.',
    )
  })

  it('still declines the write part of an identifier question', async () => {
    const text = await answerBacklog(deps(linear), parseBacklogQuery('close ENG-123'))
    expect(text).toContain('I can only read the backlog')
    expect(text).toContain('ENG-123 — Fix login')
  })
})
