import { describe, expect, it } from 'vitest'
import { LinearBacklogApi, RestGitHubBacklogApi } from '@learnn/connectors'
import { selectBacklogApi } from '../backlog-selection.js'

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
      'none',
      fetch,
    )
    expect(api).toBeInstanceOf(LinearBacklogApi)
    await api.listIssues({ owner: 'o', name: 'n' })
    expect(seen).toEqual([{ url: 'https://api.linear.app/graphql', auth: 'lin_1' }])
  })

  it('follows the repo declaration when env is unset', () => {
    const linear = { token: 'l', teamKey: 'ENG' }
    expect(selectBacklogApi({ github: {}, linear }, 'linear')).toBeInstanceOf(LinearBacklogApi)
    expect(selectBacklogApi({ github: {}, linear }, 'github')).toBeInstanceOf(RestGitHubBacklogApi)
  })

  it('fails fast when env and repo declaration disagree', () => {
    const linear = { token: 'l', teamKey: 'ENG' }
    expect(() => selectBacklogApi({ tracker: 'linear', github: {}, linear }, 'github')).toThrow(
      /LEARNN_TAG_TRACKER/,
    )
    expect(() => selectBacklogApi({ tracker: 'github', github: {}, linear }, 'linear')).toThrow(
      /LEARNN_TAG_TRACKER/,
    )
  })
})
