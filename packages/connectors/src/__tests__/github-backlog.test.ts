import { describe, it, expect } from 'vitest'
import { GITHUB_READ_OPERATIONS, assertReadOperation, isReadOperation } from '../github.js'
import { FakeGitHubBacklogApi } from '../test-utils/index.js'
import type { BacklogIssue, RepoRef } from '../github.js'

const repo: RepoRef = { owner: 'learnn-com', name: 'learnn-tag' }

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
    number: 11,
    identifier: '11',
    title: 'Bot chooses source',
    state: 'closed',
    labels: ['P1'],
    url: 'u11',
  },
  {
    number: 9,
    identifier: '9',
    title: 'Bot replies to a mention',
    state: 'open',
    labels: ['P0', 'bug'],
    url: 'u9',
  },
]

describe('backlog read operations are in the allow-list (business rule)', () => {
  it('accepts listIssues and getIssue as read operations', () => {
    for (const op of ['listIssues', 'getIssue']) {
      expect(isReadOperation(op)).toBe(true)
      expect(GITHUB_READ_OPERATIONS).toContain(op)
      expect(() => assertReadOperation(op)).not.toThrow()
    }
  })

  it('still rejects any mutation operation', () => {
    for (const op of ['createIssue', 'closeIssue', 'updateIssue', 'comment']) {
      expect(isReadOperation(op)).toBe(false)
      expect(() => assertReadOperation(op)).toThrow(/read-only/)
    }
  })
})

describe('FakeGitHubBacklogApi', () => {
  it('filters listed issues by state and label and records the call (AC-2)', async () => {
    const api = new FakeGitHubBacklogApi({ issues })
    const result = await api.listIssues(repo, { state: 'open', labels: ['P0'] })
    expect(result).toEqual({ ok: true, value: [issues[0], issues[2]] })
    expect(api.listCalls).toEqual([{ repo, filter: { state: 'open', labels: ['P0'] } }])
  })

  it('returns an issue by number, or null when none matches (AC-3)', async () => {
    const api = new FakeGitHubBacklogApi({ issues })
    expect(await api.getIssue(repo, 12)).toEqual({ ok: true, value: issues[0] })
    expect(await api.getIssue(repo, 999)).toEqual({ ok: true, value: null })
    expect(api.getCalls.map(c => c.issueNumber)).toEqual([12, 999])
  })

  it('maps an outage to a typed unavailable (edge case)', async () => {
    const api = new FakeGitHubBacklogApi({ unavailable: true })
    expect(await api.listIssues(repo)).toEqual({ ok: false, reason: 'unavailable' })
    expect(await api.getIssue(repo, 1)).toEqual({ ok: false, reason: 'unavailable' })
  })
})
