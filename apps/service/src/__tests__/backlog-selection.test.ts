import { describe, expect, it } from 'vitest'
import {
  LinearBacklogApi,
  RestGitHubBacklogApi,
  type InstallationTokenProvider,
} from '@learnn/connectors'
import { routedBacklogApi, selectBacklogApi } from '../backlog-selection.js'

describe('selectBacklogApi', () => {
  it('uses GitHub by default', () => {
    expect(selectBacklogApi({ github: { token: 'g' } })).toBeInstanceOf(RestGitHubBacklogApi)
  })

  it('uses GitHub for an explicit github tracker', () => {
    expect(selectBacklogApi({ tracker: 'github', github: {} })).toBeInstanceOf(RestGitHubBacklogApi)
  })

  it('uses Linear for a Linear-tracked channel and sends the Linear token only to Linear', async () => {
    const seen: Array<{ url: string; auth: string | undefined }> = []
    const fetch = (async (url: string, init: RequestInit) => {
      seen.push({ url, auth: (init.headers as Record<string, string>)['Authorization'] })
      return {
        ok: true,
        status: 200,
        headers: new Headers(),
        json: async () => ({ data: { issues: { nodes: [], pageInfo: {} } } }),
      } as Response
    }) as unknown as typeof globalThis.fetch
    const api = selectBacklogApi(
      { tracker: 'linear', github: { token: 'ghp' }, linear: { token: 'lin_1', teamKey: 'ENG' } },
      fetch,
    )
    expect(api).toBeInstanceOf(LinearBacklogApi)
    await api.listIssues({ owner: 'o', name: 'n' })
    expect(seen).toEqual([{ url: 'https://api.linear.app/graphql', auth: 'lin_1' }])
  })
})

describe('routedBacklogApi', () => {
  it('reads each bound repository through its own binding tracker', async () => {
    const urls: string[] = []
    const fetch = (async (url: string) => {
      urls.push(url)
      return {
        ok: true,
        status: 200,
        headers: new Headers(),
        json: async () => ({ data: { issues: { nodes: [], pageInfo: {} } } }),
      } as Response
    }) as unknown as typeof globalThis.fetch
    const api = routedBacklogApi(
      {
        github: { token: 'g' },
        linear: { token: 'l', teamKey: 'ENG' },
        channels: [
          { channelId: 'C1', repo: 'org/a', allowlist: [], admins: [], tracker: 'linear' },
          { channelId: 'C2', repo: 'org/b', allowlist: [], admins: [] },
        ],
      },
      fetch,
    )
    await api.listIssues({ owner: 'org', name: 'a' })
    await api.listIssues({ owner: 'org', name: 'b' })
    expect(urls[0]).toBe('https://api.linear.app/graphql')
    expect(urls[1]).toContain('api.github.com/repos/org/b/issues')
  })

  it('passes each repository on the shared GitHub tracker to the read grant provider', async () => {
    const calls: Parameters<InstallationTokenProvider['token']>[] = []
    const auth: (string | null)[] = []
    const api = routedBacklogApi(
      {
        github: { app: { id: '123', privateKey: 'fixture' } },
        channels: [
          { channelId: 'C1', repo: 'org/alpha', allowlist: [], admins: [] },
          { channelId: 'C2', repo: 'org/beta', allowlist: [], admins: [] },
        ],
      },
      async (_url, init) => {
        auth.push(new Headers(init?.headers).get('authorization'))
        return Response.json([])
      },
      {
        token: async (repo, use) => {
          calls.push([repo, use])
          return { ok: true, value: repo.name + '-grant' }
        },
      },
    )
    const repos = [
      { owner: 'org', name: 'alpha' },
      { owner: 'org', name: 'beta' },
    ]
    for (const repo of repos)
      await expect(api.listIssues(repo)).resolves.toEqual({ ok: true, value: [] })
    expect(calls).toEqual(repos.map(repo => [repo, 'read']))
    expect(auth).toEqual(['Bearer alpha-grant', 'Bearer beta-grant'])
  })
})
