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
    expect(parseBacklogQuery('what is ENG-123?', 'ENG').issueNumber).toBe('ENG-123')
    expect(isBacklogQuestion('what is ENG-123?', 'ENG')).toBe(true)
  })

  it('does not treat priority labels as identifiers', () => {
    expect(parseBacklogQuery('open P0 bugs', 'ENG').issueNumber).toBeUndefined()
  })

  it.each(['how does SHA-256 work?', 'explain UTF-8', 'what is GPT-4', 'ISO-8601 dates?'])(
    'GitHub path (no team key) leaves %s to the model',
    text => {
      expect(isBacklogQuestion(text)).toBe(false)
      expect(parseBacklogQuery(text).issueNumber).toBeUndefined()
    },
  )

  it('Linear path ignores identifiers of other teams', () => {
    expect(isBacklogQuestion('what is SHA-256?', 'ENG')).toBe(false)
    expect(parseBacklogQuery('what is SHA-256?', 'ENG').issueNumber).toBeUndefined()
  })

  it('keeps the bare-number path numeric', () => {
    expect(parseBacklogQuery('status of #12').issueNumber).toBe(12)
  })

  it('renders the native identifier for a single issue and a listing', async () => {
    const single = await answerBacklog(
      deps(linear),
      parseBacklogQuery('tell me about ENG-123', 'ENG'),
    )
    expect(single).toBe('ENG-123 — Fix login (open) [bug]')
    const list = await answerBacklog(deps(linear), parseBacklogQuery('open issues'))
    expect(list).toContain('• ENG-123 — Fix login (open)')
  })

  it('reports an unknown identifier plainly', async () => {
    expect(await answerBacklog(deps([]), parseBacklogQuery('what is ENG-9?', 'ENG'))).toBe(
      'No issue ENG-9 found in learnn/learnn-tag.',
    )
  })

  it('still declines the write part of an identifier question', async () => {
    const text = await answerBacklog(deps(linear), parseBacklogQuery('close ENG-123', 'ENG'))
    expect(text).toContain('I can only read the backlog')
    expect(text).toContain('ENG-123 — Fix login')
  })
})
