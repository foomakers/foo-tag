import { describe, it, expect } from 'vitest'
import { RestGitHubBacklogApi } from '../github-backlog-rest.js'
import type { RepoRef } from '../github.js'

const repo: RepoRef = { owner: 'learnn-com', name: 'learnn-tag' }

const PAGE_1 = 'https://api.github.com/repos/learnn-com/learnn-tag/issues?state=open&per_page=100'
const PAGE_2 =
  'https://api.github.com/repos/learnn-com/learnn-tag/issues?state=open&per_page=100&page=2'

interface StubPage {
  body: unknown
  link?: string
}

/** A recording fetch stub that serves keyed pages and a Link header — never the real API. */
function pagedFetch(pages: Record<string, StubPage>): {
  fetch: typeof globalThis.fetch
  calls: string[]
} {
  const calls: string[] = []
  const fetch = (async (input: RequestInfo | URL) => {
    const url = String(input)
    calls.push(url)
    const page = pages[url]
    if (!page) throw new Error(`unexpected url: ${url}`)
    return {
      ok: true,
      status: 200,
      headers: {
        get: (name: string) => (name.toLowerCase() === 'link' ? (page.link ?? null) : null),
      },
      json: async () => page.body,
    } as unknown as Response
  }) as unknown as typeof globalThis.fetch
  return { fetch, calls }
}

function issue(number: number): Record<string, unknown> {
  return { number, title: `Issue ${number}`, state: 'open', html_url: `u${number}`, labels: [] }
}

describe('RestGitHubBacklogApi pagination over the Link header (r0-3)', () => {
  it('returns issues across every page the Link header advertises (r1-g3-w1)', async () => {
    const { fetch, calls } = pagedFetch({
      [PAGE_1]: { body: [issue(1), issue(2)], link: `<${PAGE_2}>; rel="next"` },
      [PAGE_2]: { body: [issue(3)], link: undefined },
    })
    const api = new RestGitHubBacklogApi({ fetch })
    const result = await api.listIssues(repo, { state: 'open' })
    expect(result.ok).toBe(true)
    if (result.ok) expect(result.value.map(i => i.number)).toEqual([1, 2, 3])
    expect(calls).toEqual([PAGE_1, PAGE_2])
  })

  it('excludes pull requests found on a later page while counting issues across pages (r1-g3-i1)', async () => {
    const { fetch } = pagedFetch({
      [PAGE_1]: { body: [issue(1)], link: `<${PAGE_2}>; rel="next"` },
      [PAGE_2]: { body: [issue(2), { ...issue(9), pull_request: { url: 'x' } }], link: undefined },
    })
    const api = new RestGitHubBacklogApi({ fetch })
    const result = await api.listIssues(repo, { state: 'open' })
    expect(result.ok).toBe(true)
    if (result.ok) expect(result.value.map(i => i.number)).toEqual([1, 2])
  })

  it('stops after a single page when the Link header advertises no next (r1-g3-c1)', async () => {
    const { fetch, calls } = pagedFetch({
      [PAGE_1]: { body: [issue(1), issue(2)], link: undefined },
    })
    const api = new RestGitHubBacklogApi({ fetch })
    const result = await api.listIssues(repo, { state: 'open' })
    expect(result.ok).toBe(true)
    if (result.ok) expect(result.value.map(i => i.number)).toEqual([1, 2])
    expect(calls).toEqual([PAGE_1])
  })
})
