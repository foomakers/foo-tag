import {
  assertReadOperation,
  type ConnectorRead,
  type GitHubReadApi,
  type GitHubReadOperation,
  type RepoRef,
} from './github.js'

export interface RestGitHubReadApiOptions {
  /** Optional token; kept in the service environment, never in content. */
  token?: string
  /** API base; defaults to the public GitHub REST API. */
  baseUrl?: string
  /** Injectable fetch for tests; defaults to the global fetch (Node ≥ 22). */
  fetch?: typeof globalThis.fetch
}

/**
 * A read-only GitHub connector over the REST API. Every call is a `GET` routed
 * through the read-only allow-list; any failure (network, HTTP error,
 * rate-limit) becomes a typed `unavailable` result rather than a throw-through,
 * so the coordinator can take the freshness/fallback path (AC-4).
 */
export class RestGitHubReadApi implements GitHubReadApi {
  private readonly fetchFn: typeof globalThis.fetch
  private readonly baseUrl: string
  private readonly token: string | undefined

  constructor(opts: RestGitHubReadApiOptions = {}) {
    const fetchFn = opts.fetch ?? globalThis.fetch
    if (!fetchFn) throw new Error('no fetch available: pass opts.fetch')
    this.fetchFn = fetchFn
    this.baseUrl = (opts.baseUrl ?? 'https://api.github.com').replace(/\/+$/, '')
    this.token = opts.token
  }

  private async get<T>(operation: GitHubReadOperation, path: string): Promise<ConnectorRead<T>> {
    // Defence in depth: only read operations ever reach the network.
    assertReadOperation(operation)
    const headers: Record<string, string> = {
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
    }
    if (this.token) headers['Authorization'] = `Bearer ${this.token}`
    try {
      const res = await this.fetchFn(`${this.baseUrl}${path}`, { method: 'GET', headers })
      if (!res.ok) {
        return { ok: false, reason: 'unavailable', detail: `HTTP ${res.status}` }
      }
      return { ok: true, value: (await res.json()) as T }
    } catch (err) {
      return { ok: false, reason: 'unavailable', detail: String(err) }
    }
  }

  async getRemoteHead(repo: RepoRef, ref?: string): Promise<ConnectorRead<string>> {
    const target = ref ?? repo.branch ?? 'HEAD'
    const result = await this.get<{ sha?: string }>(
      'getRemoteHead',
      `/repos/${encodeURIComponent(repo.owner)}/${encodeURIComponent(repo.name)}/commits/${encodeURIComponent(target)}`,
    )
    if (!result.ok) return result
    const sha = result.value.sha
    if (!sha) return { ok: false, reason: 'unavailable', detail: 'no sha in response' }
    return { ok: true, value: sha }
  }

  /** List regular files at one immutable revision. Never follow symlinks or accept partial trees. */
  async listFiles(repo: RepoRef, commit: string): Promise<ConnectorRead<string[]>> {
    type Entry = { path: string; mode: string; type: string }
    const result = await this.get<{ tree: Entry[]; truncated: boolean }>(
      'listFiles',
      `/repos/${encodeURIComponent(repo.owner)}/${encodeURIComponent(repo.name)}/git/trees/${encodeURIComponent(commit)}?recursive=1`,
    )
    if (!result.ok) return result
    const { tree, truncated } = result.value
    if (truncated || !Array.isArray(tree)) return { ok: false, reason: 'unavailable' }
    return {
      ok: true,
      value: tree.filter(e => e.type === 'blob' && /^100(644|755)$/.test(e.mode)).map(e => e.path),
    }
  }

  async readFile(repo: RepoRef, path: string, ref?: string): Promise<ConnectorRead<string>> {
    const query = ref ? `?ref=${encodeURIComponent(ref)}` : ''
    const result = await this.get<{ content?: string; encoding?: string }>(
      'readFile',
      `/repos/${encodeURIComponent(repo.owner)}/${encodeURIComponent(repo.name)}/contents/${path.split('/').map(encodeURIComponent).join('/')}${query}`,
    )
    if (!result.ok) return result
    const { content, encoding } = result.value
    if (typeof content !== 'string' || encoding !== 'base64') {
      return { ok: false, reason: 'unavailable', detail: 'unexpected contents payload' }
    }
    return { ok: true, value: Buffer.from(content, 'base64').toString('utf8') }
  }
}
