import {
  assertReadOperation,
  type BacklogIssue,
  type ConnectorRead,
  type GitHubBacklogApi,
  type GitHubReadOperation,
  type IssueFilter,
  type IssueState,
  type RepoRef,
} from './github.js'
import { resolveGitHubToken, type GitHubTokenSource } from './github/clone-source.js'

export interface RestGitHubBacklogApiOptions {
  /** Static legacy token or a grant resolved for each repository request. */
  token?: GitHubTokenSource
  /** API base; defaults to the public GitHub REST API. */
  baseUrl?: string
  /** Injectable fetch for tests; defaults to the global fetch (Node ≥ 22). */
  fetch?: typeof globalThis.fetch
  /** Cap on items fetched per listing (GitHub page size). */
  perPage?: number
}

/** Raw GitHub issue payload fields this connector reads. */
interface RawIssue {
  number: number
  title: string
  state: string
  html_url: string
  labels?: Array<string | { name?: string } | null>
  /** Present only when the item is a pull request, never a backlog issue. */
  pull_request?: unknown
}

/** Lower-level request outcome, so a 404 can be told apart from a real failure. */
type RawResult<T> =
  | { kind: 'ok'; value: T; next: string | undefined }
  | { kind: 'status'; status: number; retryAfter: string | null }
  | { kind: 'thrown'; detail: string }

/** Absolute URL of the next page from a GitHub `Link` header (rel="next"), if any. */
function parseNextLink(linkHeader: string | null): string | undefined {
  if (!linkHeader) return undefined
  for (const part of linkHeader.split(',')) {
    const match = part.match(/<([^>]+)>\s*;\s*rel="?next"?/)
    if (match) return match[1]
  }
  return undefined
}

async function readResponse<T>(response: Response): Promise<RawResult<T>> {
  if (!response.ok)
    return {
      kind: 'status',
      status: response.status,
      retryAfter: response.headers?.get('retry-after') ?? null,
    }
  return {
    kind: 'ok',
    value: (await response.json()) as T,
    next: parseNextLink(response.headers?.get('link') ?? null),
  }
}

function normalizeState(state: string): IssueState {
  return state === 'closed' ? 'closed' : 'open'
}

function labelNames(labels: RawIssue['labels']): string[] {
  return (labels ?? [])
    .map(l => (typeof l === 'string' ? l : (l?.name ?? '')))
    .filter((name): name is string => name.length > 0)
}

function toBacklogIssue(raw: RawIssue): BacklogIssue {
  return {
    number: raw.number,
    identifier: String(raw.number),
    title: raw.title,
    state: normalizeState(raw.state),
    labels: labelNames(raw.labels),
    url: raw.html_url,
  }
}

/**
 * Read-only PM-tool connector over the GitHub Issues REST API. Every call is a
 * `GET` routed through the read-only allow-list; any failure (network, HTTP
 * error, rate-limit) becomes a typed `unavailable` result rather than a throw,
 * so the pipeline can post a "could not reach the backlog" reply (edge case).
 */
export class RestGitHubBacklogApi implements GitHubBacklogApi {
  private readonly fetchFn: typeof globalThis.fetch
  private readonly baseUrl: string
  private readonly token: GitHubTokenSource | undefined
  private readonly perPage: number

  constructor(opts: RestGitHubBacklogApiOptions = {}) {
    const fetchFn = opts.fetch ?? globalThis.fetch
    if (!fetchFn) throw new Error('no fetch available: pass opts.fetch')
    this.fetchFn = fetchFn
    this.baseUrl = (opts.baseUrl ?? 'https://api.github.com').replace(/\/+$/, '')
    this.token = opts.token
    this.perPage = opts.perPage ?? 100
  }

  private async request<T>(
    operation: GitHubReadOperation,
    repo: RepoRef,
    url: string,
  ): Promise<RawResult<T>> {
    // Defence in depth: only read operations ever reach the network.
    assertReadOperation(operation)
    const headers: Record<string, string> = {
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
    }
    try {
      if (this.token && new URL(url).origin !== new URL(this.baseUrl).origin) {
        return { kind: 'thrown', detail: 'Unexpected GitHub pagination origin' }
      }
      const grant = await resolveGitHubToken(this.token, repo)
      if (!grant.ok) return { kind: 'thrown', detail: grant.detail ?? 'GitHub token unavailable' }
      if (grant.value) headers['Authorization'] = `Bearer ${grant.value}`
      const res = await this.fetchFn(url, {
        method: 'GET',
        headers,
        ...(typeof this.token === 'function' && grant.value && { redirect: 'error' }),
      })
      return await readResponse<T>(res)
    } catch (err) {
      return {
        kind: 'thrown',
        detail: typeof this.token === 'function' ? 'GitHub request failed' : String(err),
      }
    }
  }

  private repoPath(repo: RepoRef): string {
    return `/repos/${encodeURIComponent(repo.owner)}/${encodeURIComponent(repo.name)}`
  }

  async listIssues(
    repo: RepoRef,
    filter: IssueFilter = {},
  ): Promise<ConnectorRead<BacklogIssue[]>> {
    const params = new URLSearchParams({
      state: filter.state ?? 'open',
      per_page: String(this.perPage),
    })
    if (filter.labels && filter.labels.length > 0) params.set('labels', filter.labels.join(','))
    // Follow GitHub's Link `rel="next"` across every page so the count is the
    // true total, not a single page capped at `per_page`.
    let url: string | undefined =
      `${this.baseUrl}${this.repoPath(repo)}/issues?${params.toString()}`
    const raw: RawIssue[] = []
    while (url) {
      const result: RawResult<RawIssue[]> = await this.request<RawIssue[]>('listIssues', repo, url)
      if (result.kind === 'thrown')
        return { ok: false, reason: 'unavailable', detail: result.detail }
      if (result.kind === 'status')
        return {
          ok: false,
          reason: 'unavailable',
          detail: `HTTP ${result.status}`,
          ...(result.retryAfter !== null && { retryAfter: result.retryAfter }),
        }
      if (!Array.isArray(result.value))
        return { ok: false, reason: 'unavailable', detail: 'unexpected issues payload' }
      raw.push(...result.value)
      url = result.next
    }
    // The issues endpoint also returns pull requests; a backlog answer omits them.
    const issues = raw.filter(item => item.pull_request === undefined).map(toBacklogIssue)
    return { ok: true, value: issues }
  }

  async getIssue(
    repo: RepoRef,
    issue: number | string,
  ): Promise<ConnectorRead<BacklogIssue | null>> {
    const result = await this.request<RawIssue>(
      'getIssue',
      repo,
      `${this.baseUrl}${this.repoPath(repo)}/issues/${encodeURIComponent(String(issue).replace(/^#/, ''))}`,
    )
    if (result.kind === 'thrown') return { ok: false, reason: 'unavailable', detail: result.detail }
    if (result.kind === 'status') {
      // A missing issue is a grounded "nothing matched", not a connector failure.
      if (result.status === 404) return { ok: true, value: null }
      return {
        ok: false,
        reason: 'unavailable',
        detail: `HTTP ${result.status}`,
        ...(result.retryAfter !== null && { retryAfter: result.retryAfter }),
      }
    }
    // A pull request is not a backlog issue even at its own number.
    if (result.value.pull_request !== undefined) return { ok: true, value: null }
    return { ok: true, value: toBacklogIssue(result.value) }
  }
}
