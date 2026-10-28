import { describe, it, expect } from 'vitest'
import { RestGitHubReadApi } from '../github-rest.js'
import type { RepoRef } from '../github.js'

const repo: RepoRef = { owner: 'learnn-com', name: 'learnn-tag', branch: 'main' }

function jsonResponse(body: unknown, init?: { ok?: boolean; status?: number }): Response {
  return {
    ok: init?.ok ?? true,
    status: init?.status ?? 200,
    json: async () => body,
  } as Response
}

/** A recording fetch stub — never reaches the real GitHub API. */
function stubFetch(handler: (url: string, init: RequestInit) => Response | Promise<Response>): {
  fetch: typeof globalThis.fetch
  calls: Array<{ url: string; method: string }>
} {
  const calls: Array<{ url: string; method: string }> = []
  const fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input)
    calls.push({ url, method: String(init?.method) })
    return handler(url, init ?? {})
  }) as unknown as typeof globalThis.fetch
  return { fetch, calls }
}

describe('RestGitHubReadApi (contract over a stubbed fetch)', () => {
  it('resolves the remote head SHA from the commits endpoint (AC-3)', async () => {
    const { fetch, calls } = stubFetch(() => jsonResponse({ sha: 'abc123' }))
    const api = new RestGitHubReadApi({ fetch })
    const result = await api.getRemoteHead(repo)
    expect(result).toEqual({ ok: true, value: 'abc123' })
    expect(calls[0].method).toBe('GET')
    expect(calls[0].url).toContain('/repos/learnn-com/learnn-tag/commits/main')
  })

  it('reads and base64-decodes file contents at a ref', async () => {
    const encoded = Buffer.from('hello world', 'utf8').toString('base64')
    const { fetch, calls } = stubFetch(() =>
      jsonResponse({ content: encoded, encoding: 'base64' }),
    )
    const api = new RestGitHubReadApi({ fetch })
    const result = await api.readFile(repo, 'src/index.ts', 'abc123')
    expect(result).toEqual({ ok: true, value: 'hello world' })
    expect(calls[0].url).toContain('/contents/src/index.ts?ref=abc123')
  })

  it('maps an HTTP error to a typed unavailable (AC-4, no throw-through)', async () => {
    const { fetch } = stubFetch(() => jsonResponse({}, { ok: false, status: 503 }))
    const api = new RestGitHubReadApi({ fetch })
    const result = await api.getRemoteHead(repo)
    expect(result).toEqual({ ok: false, reason: 'unavailable', detail: 'HTTP 503' })
  })

  it('maps a thrown fetch (network/rate-limit) to unavailable', async () => {
    const { fetch } = stubFetch(() => {
      throw new Error('ECONNRESET')
    })
    const api = new RestGitHubReadApi({ fetch })
    const result = await api.readFile(repo, 'README.md')
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.reason).toBe('unavailable')
  })

  it('only ever issues GET requests (read-only, AC-5)', async () => {
    const { fetch, calls } = stubFetch(() => jsonResponse({ sha: 'x' }))
    const api = new RestGitHubReadApi({ fetch })
    await api.getRemoteHead(repo)
    await api.readFile(repo, 'a.ts').catch(() => undefined)
    expect(calls.every(c => c.method === 'GET')).toBe(true)
  })
})
