interface FakeIssue {
  id: string
  identifier: string
  url: string
  description: string
  title?: string
  archivedAt?: string | undefined
  team: { key: string }
}

interface Vars {
  id?: string
  input?: { id: string; title: string; description: string }
}

const ok = (data: unknown) => new Response(JSON.stringify({ data }), { status: 200 })

/** In-memory Linear GraphQL endpoint as a `fetch`; records the root field of every call. */
export class FakeLinear {
  readonly issues = new Map<string, FakeIssue>()
  readonly calls: Array<{ kind: 'query' | 'mutation'; field: string; auth: string }> = []
  /** Next mutation fails: HTTP status, or `'lost'` = lands then the response is a 502. */
  failNextMutation: number | 'lost' | undefined
  private seq = 100

  addIssue(identifier: string, description = 'old', team = 'ENG', archivedAt?: string) {
    const issue = {
      id: `id-${identifier}`,
      identifier,
      url: `https://linear.app/x/issue/${identifier}`,
      description,
      team: { key: team },
      archivedAt,
    }
    this.issues.set(issue.id, issue)
    return issue
  }

  readonly fetch: typeof fetch = async (_url, init) => {
    const { query, variables } = JSON.parse(String(init?.body)) as {
      query: string
      variables: Vars
    }
    const auth = new Headers(init?.headers).get('Authorization') ?? ''
    const kind = /^\s*mutation\b/.test(query) ? 'mutation' : 'query'
    const field = /\{\s*(\w+)/.exec(query.slice(query.indexOf('{')))![1]!
    this.calls.push({ kind, field, auth })
    return kind === 'query' ? this.read(field, variables) : this.write(field, variables)
  }

  private read(field: string, vars: Vars) {
    if (field === 'teams') return ok({ teams: { nodes: [{ id: 'team-id' }] } })
    const found = [...this.issues.values()].find(i => i.id === vars.id || i.identifier === vars.id)
    return ok({ issue: found ?? null })
  }

  private write(field: string, vars: Vars) {
    const fail = this.failNextMutation
    if (typeof fail === 'number') {
      this.failNextMutation = undefined
      return new Response('{}', { status: fail })
    }
    const result = this.apply(field, vars)
    if (fail === 'lost') {
      this.failNextMutation = undefined
      return new Response('{}', { status: 502 })
    }
    return ok(result)
  }

  private apply(field: string, vars: Vars) {
    if (field === 'issueUpdate') {
      const issue = this.issues.get(vars.id!)!
      issue.description = vars.input!.description
      return { issueUpdate: { success: true, issue } }
    }
    if (field === 'issueCreate') {
      const { id, title, description } = vars.input!
      const n = this.seq++
      const identifier = `ENG-${n}`
      const url = `https://linear.app/x/issue/${identifier}`
      const issue = { id, identifier, url, title, description, team: { key: 'ENG' } }
      this.issues.set(id, issue)
      return { issueCreate: { success: true, issue } }
    }
    return { commentCreate: { success: true } }
  }
}
