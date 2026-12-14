import type { BacklogApi, BacklogIssue, ConnectorRead, IssueFilter, RepoRef } from '../github.js'

export interface FakeGitHubBacklogBehavior {
  /** Issues the fake returns; filtered in-memory by state/labels on `listIssues`. */
  issues?: BacklogIssue[]
  /** Set to simulate an API error/rate-limit on every call. */
  unavailable?: boolean
}

/**
 * In-memory read-only PM-tool connector for tests. Records every call so a test
 * can assert read-only behaviour (no mutation surface exists) and which filter
 * or issue number was requested.
 */
export class FakeGitHubBacklogApi implements BacklogApi {
  readonly listCalls: Array<{ repo: RepoRef; filter: IssueFilter }> = []
  readonly getCalls: Array<{ repo: RepoRef; issueNumber: number | string }> = []

  constructor(private readonly behavior: FakeGitHubBacklogBehavior = {}) {}

  async listIssues(
    repo: RepoRef,
    filter: IssueFilter = {},
  ): Promise<ConnectorRead<BacklogIssue[]>> {
    this.listCalls.push({ repo, filter })
    if (this.behavior.unavailable) return { ok: false, reason: 'unavailable' }
    const issues = (this.behavior.issues ?? []).filter(issue => {
      const stateOk = !filter.state || filter.state === 'all' || issue.state === filter.state
      const labelsOk = !filter.labels || filter.labels.every(l => issue.labels.includes(l))
      return stateOk && labelsOk
    })
    return { ok: true, value: issues }
  }

  async getIssue(
    repo: RepoRef,
    issueNumber: number | string,
  ): Promise<ConnectorRead<BacklogIssue | null>> {
    this.getCalls.push({ repo, issueNumber })
    if (this.behavior.unavailable) return { ok: false, reason: 'unavailable' }
    const found = (this.behavior.issues ?? []).find(
      issue => issue.identifier === String(issueNumber) || issue.number === issueNumber,
    )
    return { ok: true, value: found ?? null }
  }
}
