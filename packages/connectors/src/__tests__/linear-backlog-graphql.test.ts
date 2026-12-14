import { describe, expect, it } from 'vitest'
import { LinearBacklogApi } from '../linear-backlog-graphql.js'
import type { RepoRef } from '../github.js'

const repo: RepoRef = { owner: 'learnn', name: 'learnn-tag' }

const node = (n: number, type: string, labels: string[] = []) => ({
  identifier: `ENG-${n}`,
  number: n,
  title: `Issue ${n}`,
  url: `https://linear.app/x/issue/ENG-${n}`,
  state: { type },
  labels: { nodes: labels.map(name => ({ name })) },
})

type Call = { query: string; variables: Record<string, unknown>; headers: Record<string, string> }

function stub(handler: (call: Call) => unknown | Response) {
  const calls: Call[] = []
  const fetch = (async (_url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body))
    const call = { ...body, headers: init.headers as Record<string, string> }
    calls.push(call)
    const out = handler(call)
    if (out instanceof Error) throw out
    if (typeof out === 'object' && out !== null && 'status' in out && 'ok' in out)
      return out as Response
    return { ok: true, status: 200, headers: new Headers(), json: async () => out } as Response
  }) as unknown as typeof globalThis.fetch
  return { fetch, calls }
}

const page = (nodes: unknown[], endCursor: string | null = null) => ({
  data: { issues: { nodes, pageInfo: { hasNextPage: endCursor !== null, endCursor } } },
})

describe('LinearBacklogApi', () => {
  it('lists issues mapped to BacklogIssue with state collapse (AC-1)', async () => {
    const { fetch, calls } = stub(() =>
      page([
        node(1, 'started', ['P0']),
        node(2, 'completed'),
        node(3, 'canceled'),
        node(4, 'triage'),
      ]),
    )
    const api = new LinearBacklogApi({ token: 'lin_secret', fetch })
    const r = await api.listIssues(repo, { state: 'all' })
    expect(r).toEqual({
      ok: true,
      value: [
        {
          number: 1,
          identifier: 'ENG-1',
          title: 'Issue 1',
          state: 'open',
          labels: ['P0'],
          url: 'https://linear.app/x/issue/ENG-1',
        },
        {
          number: 2,
          identifier: 'ENG-2',
          title: 'Issue 2',
          state: 'closed',
          labels: [],
          url: 'https://linear.app/x/issue/ENG-2',
        },
        {
          number: 3,
          identifier: 'ENG-3',
          title: 'Issue 3',
          state: 'closed',
          labels: [],
          url: 'https://linear.app/x/issue/ENG-3',
        },
        {
          number: 4,
          identifier: 'ENG-4',
          title: 'Issue 4',
          state: 'open',
          labels: [],
          url: 'https://linear.app/x/issue/ENG-4',
        },
      ],
    })
    expect(calls[0].headers['Authorization']).toBe('lin_secret')
  })

  it('sends state, label and team filters', async () => {
    const { fetch, calls } = stub(() => page([]))
    const api = new LinearBacklogApi({ token: 't', fetch, teamKey: 'ENG' })
    await api.listIssues(repo, { state: 'open', labels: ['P0', 'bug'] })
    const filter = calls[0].variables['filter'] as {
      team: unknown
      state: { type: { in: string[] } }
      and: unknown
    }
    expect(filter.team).toEqual({ key: { eq: 'ENG' } })
    expect(filter.state.type.in).toEqual(['triage', 'backlog', 'unstarted', 'started'])
    expect(filter.and).toEqual([
      { labels: { name: { eqIgnoreCase: 'P0' } } },
      { labels: { name: { eqIgnoreCase: 'bug' } } },
    ])
    expect(calls[0].query).not.toMatch(/mutation/i)
  })

  it('follows cursor pagination', async () => {
    const { fetch, calls } = stub(c =>
      c.variables['after'] === undefined || c.variables['after'] === null
        ? page([node(1, 'started')], 'c1')
        : page([node(2, 'started')]),
    )
    const r = await new LinearBacklogApi({ token: 't', fetch }).listIssues(repo)
    expect(r.ok && r.value.map(i => i.identifier)).toEqual(['ENG-1', 'ENG-2'])
    expect(calls[1].variables['after']).toBe('c1')
  })

  it('returns an empty list when nothing matches (AC-3)', async () => {
    const { fetch } = stub(() => page([]))
    expect(await new LinearBacklogApi({ token: 't', fetch }).listIssues(repo)).toEqual({
      ok: true,
      value: [],
    })
  })

  it('reads one issue by native identifier (AC-2)', async () => {
    const { fetch, calls } = stub(() => ({ data: { issue: node(123, 'started', ['bug']) } }))
    const r = await new LinearBacklogApi({ token: 't', fetch }).getIssue(repo, 'ENG-123')
    expect(r.ok && r.value?.identifier).toBe('ENG-123')
    expect(calls[0].variables['id']).toBe('ENG-123')
  })

  it('resolves a bare number with the team key', async () => {
    const { fetch, calls } = stub(() => ({ data: { issue: node(123, 'started') } }))
    await new LinearBacklogApi({ token: 't', fetch, teamKey: 'ENG' }).getIssue(repo, 123)
    expect(calls[0].variables['id']).toBe('ENG-123')
  })

  it('resolves a bare number without team key by number filter', async () => {
    const { fetch, calls } = stub(() => page([node(123, 'started')]))
    const r = await new LinearBacklogApi({ token: 't', fetch }).getIssue(repo, 123)
    expect(r.ok && r.value?.identifier).toBe('ENG-123')
    expect(calls[0].variables['filter']).toEqual({ number: { eq: 123 } })
  })

  it('reads a missing issue as ok null (AC-2)', async () => {
    const { fetch } = stub(() => ({
      data: null,
      errors: [{ message: 'Entity not found: Issue', extensions: { type: 'invalid input' } }],
    }))
    expect(await new LinearBacklogApi({ token: 't', fetch }).getIssue(repo, 'ENG-9')).toEqual({
      ok: true,
      value: null,
    })
  })

  it.each([401, 429, 500])('maps HTTP %i to typed unavailable (AC-4)', async status => {
    const { fetch } = stub(() => ({
      ok: false,
      status,
      headers: new Headers({ 'retry-after': '7' }),
      json: async () => ({}),
    }))
    const r = await new LinearBacklogApi({ token: 'lin_secret', fetch }).listIssues(repo)
    expect(r).toMatchObject({ ok: false, reason: 'unavailable', detail: `HTTP ${status}` })
    expect(JSON.stringify(r)).not.toContain('lin_secret')
  })

  it('maps network failure and GraphQL errors to unavailable, never a throw', async () => {
    const down = stub(() => new Error('ECONNRESET'))
    expect(
      await new LinearBacklogApi({ token: 't', fetch: down.fetch }).listIssues(repo),
    ).toMatchObject({
      ok: false,
      reason: 'unavailable',
    })
    const gql = stub(() => ({ errors: [{ message: 'boom' }] }))
    expect(
      await new LinearBacklogApi({ token: 't', fetch: gql.fetch }).listIssues(repo),
    ).toMatchObject({
      ok: false,
      reason: 'unavailable',
    })
  })
})
