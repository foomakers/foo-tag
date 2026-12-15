import type {
  BacklogApi,
  BacklogIssue,
  ConnectorRead,
  IssueFilter,
  IssueState,
  RepoRef,
} from './github.js'
import { assertLinearReadOperation, type LinearReadOperation } from './linear.js'

export interface LinearBacklogApiOptions {
  /** Linear API token; kept in the service environment, never in content. */
  token?: string
  /** Optional team key (`ENG`) scoping listings and bare-number lookups. */
  teamKey?: string
  /** GraphQL endpoint; defaults to the public Linear API. */
  baseUrl?: string
  /** Injectable fetch for tests; defaults to the global fetch. */
  fetch?: typeof globalThis.fetch
  /** GraphQL page size. */
  pageSize?: number
  /** Cap on items fetched per listing. */
  maxItems?: number
  /** Per-request timeout in ms. */
  timeoutMs?: number
}

interface RawIssue {
  identifier: string
  number: number
  title: string
  url: string
  state?: { type?: string } | null
  labels?: { nodes?: Array<{ name?: string } | null> } | null
}

interface Page {
  nodes: RawIssue[]
  pageInfo?: { hasNextPage?: boolean; endCursor?: string | null }
}

type Raw<T> =
  | { kind: 'ok'; data: T }
  | { kind: 'missing' }
  | { kind: 'failed'; detail: string; retryAfter?: string | null }

const OPEN_TYPES = ['triage', 'backlog', 'unstarted', 'started']
const CLOSED_TYPES = ['completed', 'canceled']

const FIELDS = 'identifier number title url state { type } labels { nodes { name } }'
const LIST_QUERY = `query ListIssues($filter: IssueFilter, $first: Int, $after: String) { issues(filter: $filter, first: $first, after: $after) { nodes { ${FIELDS} } pageInfo { hasNextPage endCursor } } }`
const GET_QUERY = `query GetIssue($id: String!) { issue(id: $id) { ${FIELDS} } }`

function nextCursor(page: Page): string | null {
  const { hasNextPage, endCursor } = page.pageInfo ?? {}
  return hasNextPage && endCursor ? endCursor : null
}

function toBacklogIssue(raw: RawIssue): BacklogIssue {
  const type = raw.state?.type ?? ''
  const state: IssueState = CLOSED_TYPES.includes(type) ? 'closed' : 'open'
  return {
    number: raw.number,
    identifier: raw.identifier,
    title: raw.title,
    state,
    labels: (raw.labels?.nodes ?? []).map(l => l?.name ?? '').filter(n => n.length > 0),
    url: raw.url,
  }
}

async function parseResponse<T>(res: Response): Promise<Raw<T>> {
  if (!res.ok)
    return {
      kind: 'failed',
      detail: `HTTP ${res.status}`,
      retryAfter: res.headers?.get('retry-after') ?? null,
    }
  const body = (await res.json()) as { data?: T | null; errors?: Array<{ message?: string }> }
  if (body.errors && body.errors.length > 0)
    return body.errors.some(e => /not found/i.test(e.message ?? ''))
      ? { kind: 'missing' }
      : { kind: 'failed', detail: 'GraphQL error' }
  if (body.data === undefined || body.data === null)
    return { kind: 'failed', detail: 'unexpected payload' }
  return { kind: 'ok', data: body.data }
}

/**
 * Read-only PM-tool connector over the Linear GraphQL API. Every call is a
 * query routed through the read-only allow-list; any failure becomes a typed
 * `unavailable` result, never a throw.
 */
export class LinearBacklogApi implements BacklogApi {
  private readonly fetchFn: typeof globalThis.fetch
  private readonly baseUrl: string
  private readonly pageSize: number
  private readonly maxItems: number
  private readonly timeoutMs: number

  constructor(private readonly opts: LinearBacklogApiOptions = {}) {
    const fetchFn = opts.fetch ?? globalThis.fetch
    if (!fetchFn) throw new Error('no fetch available: pass opts.fetch')
    this.fetchFn = fetchFn
    this.baseUrl = opts.baseUrl ?? 'https://api.linear.app/graphql'
    this.pageSize = opts.pageSize ?? 50
    this.maxItems = opts.maxItems ?? 250
    this.timeoutMs = opts.timeoutMs ?? 10_000
  }

  private async request<T>(
    operation: LinearReadOperation,
    query: string,
    variables: Record<string, unknown>,
  ): Promise<Raw<T>> {
    // Defence in depth: only read operations ever reach the network.
    assertLinearReadOperation(operation)
    const headers: Record<string, string> = { 'Content-Type': 'application/json' }
    if (this.opts.token) headers['Authorization'] = this.opts.token
    try {
      const res = await this.fetchFn(this.baseUrl, {
        method: 'POST',
        headers,
        body: JSON.stringify({ query, variables }),
        signal: AbortSignal.timeout(this.timeoutMs),
      })
      return await parseResponse<T>(res)
    } catch (err) {
      return { kind: 'failed', detail: String(err) }
    }
  }

  private unavailable(r: Extract<Raw<unknown>, { kind: 'failed' }>): ConnectorRead<never> {
    return {
      ok: false,
      reason: 'unavailable',
      detail: r.detail,
      ...(r.retryAfter != null && { retryAfter: r.retryAfter }),
    }
  }

  private listFilter(filter: IssueFilter): Record<string, unknown> {
    const out: Record<string, unknown> = {}
    if (this.opts.teamKey) out['team'] = { key: { eq: this.opts.teamKey } }
    const state = filter.state ?? 'open'
    if (state !== 'all')
      out['state'] = { type: { in: state === 'open' ? OPEN_TYPES : CLOSED_TYPES } }
    if (filter.labels && filter.labels.length > 0)
      out['and'] = filter.labels.map(name => ({ labels: { name: { eqIgnoreCase: name } } }))
    return out
  }

  async listIssues(
    _repo: RepoRef,
    filter: IssueFilter = {},
  ): Promise<ConnectorRead<BacklogIssue[]>> {
    const gqlFilter = this.listFilter(filter)
    const raw: RawIssue[] = []
    let after: string | null = null
    while (raw.length < this.maxItems) {
      const r: Raw<{ issues?: Page }> = await this.request('listIssues', LIST_QUERY, {
        filter: gqlFilter,
        first: this.pageSize,
        after,
      })
      if (r.kind === 'failed') return this.unavailable(r)
      const page = r.kind === 'ok' ? r.data.issues : undefined
      if (!page || !Array.isArray(page.nodes))
        return { ok: false, reason: 'unavailable', detail: 'unexpected issues payload' }
      raw.push(...page.nodes)
      after = nextCursor(page)
      if (after === null) break
    }
    return { ok: true, value: raw.slice(0, this.maxItems).map(toBacklogIssue) }
  }

  async getIssue(
    _repo: RepoRef,
    issue: number | string,
  ): Promise<ConnectorRead<BacklogIssue | null>> {
    const ref = String(issue).replace(/^#/, '')
    const bare = /^\d+$/.test(ref)
    if (bare && !this.opts.teamKey) return this.getByNumber(Number(ref))
    const id = bare ? `${this.opts.teamKey}-${ref}` : ref
    const r: Raw<{ issue?: RawIssue | null }> = await this.request('getIssue', GET_QUERY, { id })
    if (r.kind === 'failed') return this.unavailable(r)
    const node = r.kind === 'ok' ? r.data.issue : undefined
    return { ok: true, value: node ? toBacklogIssue(node) : null }
  }

  private async getByNumber(number: number): Promise<ConnectorRead<BacklogIssue | null>> {
    const r: Raw<{ issues?: Page }> = await this.request('getIssue', LIST_QUERY, {
      filter: { number: { eq: number } },
      first: 1,
    })
    if (r.kind === 'failed') return this.unavailable(r)
    const node = r.kind === 'ok' ? r.data.issues?.nodes?.[0] : undefined
    return { ok: true, value: node ? toBacklogIssue(node) : null }
  }
}
