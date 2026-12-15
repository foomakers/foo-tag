export interface FakeLinearIssue {
  identifier: string
  number: number
  title: string
  url: string
  stateType: string
  labels: string[]
}

export interface FakeLinearBehavior {
  issues?: FakeLinearIssue[]
  /** Server page size, to exercise cursor pagination. */
  pageSize?: number
  /** Fail every request: an HTTP status, or `network` for a thrown error. */
  fail?: number | 'network'
}

type Vars = {
  filter?: {
    team?: { key: { eq: string } }
    state?: { type: { in: string[] } }
    and?: Array<{ labels: { name: { eqIgnoreCase: string } } }>
    number?: { eq: number }
  }
  first?: number
  after?: string | null
  id?: string
}

const node = (i: FakeLinearIssue) => ({
  identifier: i.identifier,
  number: i.number,
  title: i.title,
  url: i.url,
  state: { type: i.stateType },
  labels: { nodes: i.labels.map(name => ({ name })) },
})

function matches(i: FakeLinearIssue, f: NonNullable<Vars['filter']>): boolean {
  const team = !f.team || i.identifier.startsWith(`${f.team.key.eq}-`)
  const state = !f.state || f.state.type.in.includes(i.stateType)
  const labels = (f.and ?? []).every(c =>
    i.labels.some(l => l.toLowerCase() === c.labels.name.eqIgnoreCase.toLowerCase()),
  )
  return team && state && labels && (!f.number || i.number === f.number.eq)
}

/**
 * In-memory Linear GraphQL endpoint for tests: a `fetch` that answers the
 * connector's `issues` / `issue` queries from a fixed dataset and records every
 * request so a test can assert read-only behaviour and credential handling.
 */
export function createFakeLinearFetch(behavior: FakeLinearBehavior = {}) {
  const requests: Array<{ query: string; variables: Vars; authorization?: string | undefined }> = []
  const all = behavior.issues ?? []
  const fetch = (async (_url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body)) as { query: string; variables: Vars }
    requests.push({
      ...body,
      authorization: (init.headers as Record<string, string>)['Authorization'],
    })
    if (behavior.fail === 'network') throw new Error('network down')
    const json = (data: unknown) =>
      ({ ok: true, status: 200, headers: new Headers(), json: async () => data }) as Response
    if (behavior.fail !== undefined)
      return { ok: false, status: behavior.fail, headers: new Headers() } as Response
    const v = body.variables
    if (v.id !== undefined) {
      const found = all.find(i => i.identifier === v.id)
      return found
        ? json({ data: { issue: node(found) } })
        : json({ data: null, errors: [{ message: 'Entity not found: Issue' }] })
    }
    const hits = all.filter(i => matches(i, v.filter ?? {}))
    const size = Math.min(v.first ?? 50, behavior.pageSize ?? 50)
    const start = v.after ? Number(v.after) : 0
    const end = start + size
    return json({
      data: {
        issues: {
          nodes: hits.slice(start, end).map(node),
          pageInfo: { hasNextPage: end < hits.length, endCursor: String(end) },
        },
      },
    })
  }) as unknown as typeof globalThis.fetch
  return { fetch, requests }
}
