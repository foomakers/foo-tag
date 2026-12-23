/** A reference to a GitHub repository (and an optional default branch/ref). */
export interface RepoRef {
  owner: string
  name: string
  branch?: string
}

export function parseRepoName(repo: string): RepoRef {
  const slash = repo.indexOf('/')
  if (slash < 0) return { owner: repo, name: '' }
  return { owner: repo.slice(0, slash), name: repo.slice(slash + 1) }
}

/**
 * Result of a read-only connector call: a value, or a typed `unavailable`
 * (API error / rate-limit) so a caller can take the fallback path instead of
 * seeing an exception that hides the fallback case.
 */
export type ConnectorRead<T> =
  | { ok: true; value: T }
  | { ok: false; reason: 'unavailable'; detail?: string; retryAfter?: string | null }

/** The explicit read-only GitHub operations the connector is allowed to perform. */
export const GITHUB_READ_OPERATIONS = [
  'getRemoteHead',
  'readFile',
  'listIssues',
  'getIssue',
] as const
export type GitHubReadOperation = (typeof GITHUB_READ_OPERATIONS)[number]

const READ_OPERATION_SET: ReadonlySet<string> = new Set(GITHUB_READ_OPERATIONS)

/** True only for an operation in the explicit read-only allow-list. */
export function isReadOperation(op: string): op is GitHubReadOperation {
  return READ_OPERATION_SET.has(op)
}

/** Reject any operation not in the read-only allow-list — there is no mutation path. */
export function assertReadOperation(op: string): asserts op is GitHubReadOperation {
  if (!isReadOperation(op)) {
    throw new Error(`github connector operation not allowed (read-only): ${op}`)
  }
}

/**
 * Read-only GitHub connector seam, consumed by Execution via this contract.
 * No write/mutation method exists on the interface (AC-5): the only surface is
 * remote-head resolution and file reads.
 */
export interface GitHubReadApi {
  /** Resolve the remote head commit SHA for the repo's default (or given) ref. */
  getRemoteHead(repo: RepoRef, ref?: string): Promise<ConnectorRead<string>>
  /** Read a single file's contents at a ref (default: the repo's head). */
  readFile(repo: RepoRef, path: string, ref?: string): Promise<ConnectorRead<string>>
}

/** Open or closed — the only two issue states the PM-tool read reports. */
export type IssueState = 'open' | 'closed'

/** A backlog item (tracker issue) reduced to what a Slack answer needs. */
export interface BacklogIssue {
  number: number
  /** Tracker-native identifier: `"12"` for GitHub, `ENG-123` for Linear. */
  identifier: string
  title: string
  state: IssueState
  labels: string[]
  url: string
}

/** Read filter for a backlog listing: state (default `open`) and label names. */
export interface IssueFilter {
  state?: IssueState | 'all'
  labels?: string[]
}

/**
 * Read-only PM-tool (tracker-agnostic) seam, separate from the repository-source
 * reads above: listing and single-issue lookup only. No mutation method exists
 * (business rule: only allowed read operations; every other is rejected).
 */
export interface BacklogApi {
  /** List issues matching a filter; pull requests are excluded. */
  listIssues(repo: RepoRef, filter?: IssueFilter): Promise<ConnectorRead<BacklogIssue[]>>
  /** Fetch one issue by number or native identifier; a missing issue reads as `ok` with `null`. */
  getIssue(repo: RepoRef, issue: number | string): Promise<ConnectorRead<BacklogIssue | null>>
}

/** Back-compat alias of {@link BacklogApi}. */
export type GitHubBacklogApi = BacklogApi
