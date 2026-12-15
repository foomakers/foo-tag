import { createHash } from 'node:crypto'
import { assertAllowedGraphql } from './operation-list.js'

const ENDPOINT = 'https://api.linear.app/graphql'

export interface WrittenLinearIssue {
  /** Linear identifier, e.g. `ENG-12`. */
  identifier: string
  url: string
}

/** Retry-stable client-assigned UUID: same team + body → same id, so a retry (even a new run) reconciles. */
export function clientIssueId(team: string, body: string): string {
  const h = createHash('sha256').update(`issueCreate:${team}::${body}`).digest('hex')
  const variant = ((parseInt(h[16]!, 16) & 0x3) | 0x8).toString(16)
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-${variant}${h.slice(17, 20)}-${h.slice(20, 32)}`
}

/** Idempotency key for a Linear write; the exact body is part of the identity. */
export function linearWriteKey(op: string, target: string, body: string): string {
  const hash = createHash('sha256').update(`${op}:${target}::${body}`).digest('hex')
  return 'linear:' + hash.slice(0, 32)
}

interface LinearIssueNode {
  id: string
  identifier: string
  url: string
  description: string
  archivedAt?: string | null
  team: { key: string }
}
interface LinearData {
  issue?: LinearIssueNode | null
  issueUpdate?: { success: boolean; issue?: LinearIssueNode }
  issueCreate?: { success: boolean; issue?: LinearIssueNode }
  commentCreate?: { success: boolean }
  teams?: { nodes?: Array<{ id: string }> }
}

interface GraphqlResponse {
  data?: LinearData
  errors?: unknown[]
}

const ISSUE_FIELDS = 'id identifier url description archivedAt team { key }'

/** Allow-listed GraphQL transport: the key is injected here, never seen by the caller. */
function linearTransport(token: string | undefined, fetchImpl: typeof fetch) {
  return async function gql(query: string, variables: Record<string, unknown>) {
    assertAllowedGraphql(query)
    const response = await fetchImpl(ENDPOINT, {
      method: 'POST',
      headers: { Authorization: token ?? '', 'Content-Type': 'application/json' },
      body: JSON.stringify({ query, variables }),
      redirect: 'error',
      signal: AbortSignal.timeout(15000),
    })
    if (response.status >= 400 && response.status < 500 && response.status !== 408)
      throw Object.assign(new Error('Linear request rejected'), { status: response.status })
    if (!response.ok) throw new Error('Unconfirmed Linear write')
    const json = (await response.json()) as GraphqlResponse
    if (json.errors?.length) throw Object.assign(new Error('Linear error'), { status: 400 })
    return json.data ?? {}
  }
}

function confirmedIssue(teamKey: string, issue: LinearIssueNode | null | undefined, body: string) {
  if (!issue || issue.description !== body || issue.team.key !== teamKey)
    throw new Error('Unconfirmed Linear write')
  return { identifier: issue.identifier, url: issue.url }
}

type Gql = ReturnType<typeof linearTransport>

async function createLinearIssue(
  ctx: {
    gql: Gql
    readIssue: (id: string) => Promise<LinearIssueNode | null | undefined>
    teamKey: string
  },
  { id, title, body }: { id: string; title: string; body: string },
): Promise<WrittenLinearIssue | undefined> {
  const existing = await ctx.readIssue(id).catch(() => undefined)
  if (existing) return confirmedIssue(ctx.teamKey, existing, body)
  const teams = await ctx.gql(
    `query($key: String!) { teams(filter: { key: { eq: $key } }) { nodes { id } } }`,
    { key: ctx.teamKey },
  )
  const teamId = teams.teams?.nodes?.[0]?.id
  if (!teamId) return
  const data = await ctx.gql(
    `mutation($input: IssueCreateInput!) { issueCreate(input: $input) { success issue { ${ISSUE_FIELDS} } } }`,
    { input: { id, teamId, title, description: body } },
  )
  if (!data.issueCreate?.success) throw new Error('Unconfirmed Linear write')
  return confirmedIssue(ctx.teamKey, data.issueCreate.issue, body)
}

/**
 * Host side of the Linear write path (credential proxy): only the allow-listed mutations.
 * `fetchImpl` is injectable for fakes.
 */
export function linearIssueProxy(
  teamKey: string,
  token: string | undefined,
  fetchImpl: typeof fetch = fetch,
) {
  const gql = linearTransport(token, fetchImpl)
  const readIssue = async (id: string) =>
    (await gql(`query($id: String!) { issue(id: $id) { ${ISSUE_FIELDS} } }`, { id })).issue

  return {
    /** Update only: a missing/archived/foreign-team issue is a definite refusal, never a create. */
    async updateIssue(identifier: string, body: string): Promise<WrittenLinearIssue | undefined> {
      if (!token || !/^[A-Z][A-Z0-9]*-[1-9]\d*$/.test(identifier) || !body.trim()) return
      const current = await readIssue(identifier)
      if (!current || current.archivedAt || current.team.key !== teamKey) return
      if (current.description === body) return confirmedIssue(teamKey, current, body)
      const data = await gql(
        `mutation($id: String!, $input: IssueUpdateInput!) { issueUpdate(id: $id, input: $input) { success issue { ${ISSUE_FIELDS} } } }`,
        { id: current.id, input: { description: body } },
      )
      if (!data.issueUpdate?.success) throw new Error('Unconfirmed Linear write')
      return confirmedIssue(teamKey, data.issueUpdate.issue, body)
    },
    /** Create with a client-assigned `id`; a retry reconciles to the existing issue. */
    createIssue: async (id: string, title: string, body: string) =>
      token && title.trim() && body.trim()
        ? createLinearIssue({ gql, readIssue, teamKey }, { id, title, body })
        : undefined,
    async commentCreate(issueId: string, body: string): Promise<boolean> {
      if (!token || !body.trim()) return false
      const data = await gql(
        `mutation($input: CommentCreateInput!) { commentCreate(input: $input) { success } }`,
        { input: { issueId, body } },
      )
      return Boolean(data.commentCreate?.success)
    },
  }
}
