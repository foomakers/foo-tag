import {
  assertReadOperation,
  type ConnectorRead,
  type GitHubReadApi,
  type GitHubReadOperation,
  type RepoRef,
} from './github.js'
import { resolveGitHubToken, type GitHubTokenSource } from './github/clone-source.js'

export interface RestGitHubReadApiOptions {
  /** Static legacy token or a grant resolved for each repository request. */
  token?: GitHubTokenSource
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
  private readonly token: GitHubTokenSource | undefined

  constructor(opts: RestGitHubReadApiOptions = {}) {
    const fetchFn = opts.fetch ?? globalThis.fetch
    if (!fetchFn) throw new Error('no fetch available: pass opts.fetch')
    this.fetchFn = fetchFn
    this.baseUrl = (opts.baseUrl ?? 'https://api.github.com').replace(/\/+$/, '')
    this.token = opts.token
  }

  private async get<T>(
    operation: GitHubReadOperation,
    repo: RepoRef,
    path: string,
  ): Promise<ConnectorRead<T>> {
    // Defence in depth: only read operations ever reach the network.
    assertReadOperation(operation)
    const headers: Record<string, string> = {
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
    }
    try {
      const grant = await resolveGitHubToken(this.token, repo)
      if (!grant.ok) return grant
      if (grant.value) headers['Authorization'] = `Bearer ${grant.value}`
      const res = await this.fetchFn(`${this.baseUrl}${path}`, {
        method: 'GET',
        headers,
        ...(typeof this.token === 'function' && grant.value && { redirect: 'error' }),
      })
      if (!res.ok) {
        return { ok: false, reason: 'unavailable', detail: `HTTP ${res.status}` }
      }
      return { ok: true, value: (await res.json()) as T }
    } catch (err) {
      return {
        ok: false,
        reason: 'unavailable',
        detail: typeof this.token === 'function' ? 'GitHub request failed' : String(err),
      }
    }
  }

  async getRemoteHead(repo: RepoRef, ref?: string): Promise<ConnectorRead<string>> {
    const target = ref ?? repo.branch ?? 'HEAD'
    const result = await this.get<{ sha?: string }>(
      'getRemoteHead',
      repo,
      `/repos/${encodeURIComponent(repo.owner)}/${encodeURIComponent(repo.name)}/commits/${encodeURIComponent(target)}`,
    )
    if (!result.ok) return result
    const sha = result.value.sha
    if (!sha) return { ok: false, reason: 'unavailable', detail: 'no sha in response' }
    return { ok: true, value: sha }
  }

  async readFile(repo: RepoRef, path: string, ref?: string): Promise<ConnectorRead<string>> {
    const query = ref ? `?ref=${encodeURIComponent(ref)}` : ''
    const result = await this.get<{ content?: string; encoding?: string }>(
      'readFile',
      repo,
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
