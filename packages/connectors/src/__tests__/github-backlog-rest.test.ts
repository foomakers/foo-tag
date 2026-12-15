import { describe, it, expect } from 'vitest'
import { RestGitHubBacklogApi } from '../github-backlog-rest.js'
import type { RepoRef } from '../github.js'

const repo: RepoRef = { owner: 'learnn-com', name: 'learnn-tag' }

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

describe('RestGitHubBacklogApi (contract over a stubbed fetch)', () => {
  it('lists issues with a state+labels filter and excludes pull requests (AC-1, AC-2)', async () => {
    const { fetch, calls } = stubFetch(() =>
      jsonResponse([
        {
          number: 12,
          title: 'Backlog answer',
          state: 'open',
          html_url: 'u12',
          labels: [{ name: 'P0' }],
        },
        {
          number: 7,
          title: 'A PR',
          state: 'open',
          html_url: 'u7',
          labels: [],
          pull_request: { url: 'x' },
        },
      ]),
    )
    const api = new RestGitHubBacklogApi({ fetch })
    const result = await api.listIssues(repo, { state: 'open', labels: ['P0'] })
    expect(result).toEqual({
      ok: true,
      value: [
        {
          number: 12,
          identifier: '12',
          title: 'Backlog answer',
          state: 'open',
          labels: ['P0'],
          url: 'u12',
        },
      ],
    })
    expect(calls[0].method).toBe('GET')
    expect(calls[0].url).toContain('/repos/learnn-com/learnn-tag/issues?')
    expect(calls[0].url).toContain('state=open')
    expect(calls[0].url).toContain('labels=P0')
  })

  it('reads a single issue by number (AC-2)', async () => {
    const { fetch, calls } = stubFetch(() =>
      jsonResponse({
        number: 12,
        title: 'Backlog answer',
        state: 'open',
        html_url: 'u12',
        labels: ['P0'],
      }),
    )
    const api = new RestGitHubBacklogApi({ fetch })
    const result = await api.getIssue(repo, 12)
    expect(result).toEqual({
      ok: true,
      value: {
        number: 12,
        identifier: '12',
        title: 'Backlog answer',
        state: 'open',
        labels: ['P0'],
        url: 'u12',
      },
    })
    expect(calls[0].url).toContain('/repos/learnn-com/learnn-tag/issues/12')
  })

  it('maps a 404 single issue to a grounded null, not a failure (AC-3)', async () => {
    const { fetch } = stubFetch(() => jsonResponse({}, { ok: false, status: 404 }))
    const api = new RestGitHubBacklogApi({ fetch })
    expect(await api.getIssue(repo, 999)).toEqual({ ok: true, value: null })
  })

  it('maps an HTTP error to a typed unavailable (edge case, no throw-through)', async () => {
    const { fetch } = stubFetch(() => jsonResponse({}, { ok: false, status: 503 }))
    const api = new RestGitHubBacklogApi({ fetch })
    expect(await api.listIssues(repo)).toEqual({
      ok: false,
      reason: 'unavailable',
      detail: 'HTTP 503',
    })
  })

  it('maps a thrown fetch (network/rate-limit) to unavailable (edge case)', async () => {
    const { fetch } = stubFetch(() => {
      throw new Error('ECONNRESET')
    })
    const api = new RestGitHubBacklogApi({ fetch })
    const result = await api.getIssue(repo, 1)
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.reason).toBe('unavailable')
  })

  it('defaults the listing state to open (business rule: read-only)', async () => {
    const { fetch, calls } = stubFetch(() => jsonResponse([]))
    const api = new RestGitHubBacklogApi({ fetch })
    await api.listIssues(repo)
    expect(calls[0].url).toContain('state=open')
  })
})
