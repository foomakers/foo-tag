import { describe, expect, it } from 'vitest'
import { LinearBacklogApi } from '../linear-backlog-graphql.js'
import { createFakeLinearFetch, type FakeLinearIssue } from '../test-utils/index.js'

const repo = { owner: 'learnn', name: 'learnn-tag' }
const TOKEN = 'lin_api_SECRET'

const issue = (n: number, stateType: string, labels: string[] = []): FakeLinearIssue => ({
  identifier: `ENG-${n}`,
  number: n,
  title: `Issue ${n}`,
  url: `https://linear.app/learnn/issue/ENG-${n}`,
  stateType,
  labels,
})

const dataset = [
  issue(1, 'started', ['P0', 'bug']),
  issue(2, 'unstarted', ['P1']),
  issue(3, 'completed', ['P0']),
  issue(4, 'canceled'),
  issue(5, 'backlog', ['P0']),
]

const api = (b: Parameters<typeof createFakeLinearFetch>[0]) => {
  const fake = createFakeLinearFetch(b)
  return { fake, api: new LinearBacklogApi({ token: TOKEN, fetch: fake.fetch, pageSize: 2 }) }
}

describe('Linear backlog connector contract (fake Linear API)', () => {
  it('AC-1: lists open issues, filtered by state and labels', async () => {
    const { api: linear } = api({ issues: dataset, pageSize: 2 })
    const open = await linear.listIssues(repo, { state: 'open' })
    expect(open.ok && open.value.map(i => i.identifier)).toEqual(['ENG-1', 'ENG-2', 'ENG-5'])
    const p0 = await linear.listIssues(repo, { state: 'open', labels: ['p0'] })
    expect(p0.ok && p0.value.map(i => i.identifier)).toEqual(['ENG-1', 'ENG-5'])
    const closed = await linear.listIssues(repo, { state: 'closed' })
    expect(closed.ok && closed.value.every(i => i.state === 'closed')).toBe(true)
  })

  it('pagination: reads every page', async () => {
    const { api: linear, fake } = api({ issues: dataset, pageSize: 2 })
    const all = await linear.listIssues(repo, { state: 'all' })
    expect(all.ok && all.value).toHaveLength(5)
    expect(fake.requests.length).toBeGreaterThan(1)
  })

  it('AC-2: single issue by identifier, or null when missing', async () => {
    const { api: linear } = api({ issues: dataset })
    const found = await linear.getIssue(repo, 'ENG-1')
    expect(found.ok && found.value).toMatchObject({ identifier: 'ENG-1', labels: ['P0', 'bug'] })
    expect(await linear.getIssue(repo, 'ENG-99')).toEqual({ ok: true, value: null })
  })

  it('AC-3: no match is an empty list', async () => {
    const { api: linear } = api({ issues: dataset })
    expect(await linear.listIssues(repo, { state: 'open', labels: ['P2'] })).toEqual({
      ok: true,
      value: [],
    })
  })

  it.each([401, 429, 'network' as const])(
    'AC-4: %s is unavailable, no throw, no token',
    async fail => {
      const { api: linear } = api({ issues: dataset, fail })
      const list = await linear.listIssues(repo)
      const one = await linear.getIssue(repo, 'ENG-1')
      for (const r of [list, one]) {
        expect(r).toMatchObject({ ok: false, reason: 'unavailable' })
        expect(JSON.stringify(r)).not.toContain(TOKEN)
      }
    },
  )

  it('is read-only: only queries are sent, token only in the auth header', async () => {
    const { api: linear, fake } = api({ issues: dataset })
    await linear.listIssues(repo)
    await linear.getIssue(repo, 'ENG-2')
    for (const r of fake.requests) {
      expect(r.query.trimStart().startsWith('query')).toBe(true)
      expect(r.query).not.toMatch(/mutation/i)
      expect(r.authorization).toBe(TOKEN)
      expect(JSON.stringify(r.variables)).not.toContain(TOKEN)
    }
  })
})
