import {
  assertWriteOperation,
  classifyWriteError,
  invalidInput,
  isNonEmptyString,
  type WriteConnector,
} from './write.js'

export const GITHUB_WRITE_OPERATIONS = ['issue.create', 'issue.comment'] as const

/** Low-level GitHub port; the REST adapter and the fake both implement it. */
export interface GitHubWriteApi {
  /** Returns the artifact URL. */
  createIssue(repo: string, title: string, body: string): Promise<string>
  commentIssue(repo: string, number: number, body: string): Promise<string>
  /** Looks an artifact up by its idempotency marker; throws when the lookup itself fails. */
  findByMarker(
    repo: string,
    marker: string,
    scope: { issueNumber?: number | undefined; since?: string | undefined },
  ): Promise<string | undefined>
  /** True when `url` is an existing artifact in `repo`. */
  exists(repo: string, url: string): Promise<boolean>
}

/** Lookup lower bound: plannedAt minus a margin for clock skew between us and GitHub. */
const SINCE_MARGIN_MS = 5 * 60_000
const sinceOf = (plannedAt?: string) => {
  const t = plannedAt ? Date.parse(plannedAt) : NaN
  return Number.isNaN(t) ? undefined : new Date(t - SINCE_MARGIN_MS).toISOString()
}

const markerOf = (key: string) => `<!-- idempotency-key:${key} -->`
const withMarker = (body: string, key?: string) => (key ? `${body}\n\n${markerOf(key)}` : body)

interface GitHubInput {
  repo: string
  title?: string | undefined
  body: string
  number?: number | undefined
}

const isOptional = (v: unknown, ok: (x: unknown) => boolean) => v === undefined || ok(v)

function parseInput(op: string, input: unknown): GitHubInput {
  const { repo, title, body, number } = (input ?? {}) as Record<string, unknown>
  if (!isNonEmptyString(repo) || typeof body !== 'string')
    throw invalidInput(`${op} needs repo and body`)
  if (!isOptional(title, x => typeof x === 'string')) throw invalidInput('title must be a string')
  if (!isOptional(number, Number.isSafeInteger)) throw invalidInput('number must be an integer')
  if (op === 'issue.comment' && number === undefined)
    throw invalidInput('issue.comment needs number')
  return { repo, body, title: title as string | undefined, number: number as number | undefined }
}

/** GitHub has no native idempotency key: a body marker carries it and `reconcile` looks it up. */
export class GitHubWriteConnector implements WriteConnector {
  readonly operations: readonly string[] = GITHUB_WRITE_OPERATIONS

  constructor(private readonly api: GitHubWriteApi) {}

  async execute({
    op,
    input,
    idempotencyKey,
    plannedAt,
  }: Parameters<WriteConnector['execute']>[0]) {
    assertWriteOperation(this, op)
    const { repo, title, body, number } = parseInput(op, input)
    // Same key already landed (retry after a lost response): return it, never write twice.
    if (idempotencyKey) {
      const landed = await this.api.findByMarker(repo, markerOf(idempotencyKey), {
        issueNumber: number,
        since: sinceOf(plannedAt),
      })
      if (landed) return { externalRef: landed }
    }
    const text = withMarker(body, idempotencyKey)
    const externalRef =
      op === 'issue.create'
        ? await this.api.createIssue(repo, title ?? '', text)
        : await this.api.commentIssue(repo, number as number, text)
    return { externalRef }
  }

  classifyError = classifyWriteError

  async reconcile({
    op,
    input,
    idempotencyKey,
    plannedAt,
  }: Parameters<WriteConnector['reconcile']>[0]) {
    assertWriteOperation(this, op)
    if (!idempotencyKey) return { outcome: 'unresolved' as const }
    const { repo, number } = parseInput(op, input)
    try {
      const found = await this.api.findByMarker(repo, markerOf(idempotencyKey), {
        issueNumber: number,
        since: sinceOf(plannedAt),
      })
      return found
        ? { outcome: 'succeeded' as const, externalRef: found }
        : { outcome: 'failed' as const }
    } catch {
      return { outcome: 'unresolved' as const }
    }
  }

  async verifyRef(op: string, ref: string) {
    assertWriteOperation(this, op)
    const m = /^https:\/\/github\.com\/([^/]+\/[^/]+)\/(issues|pull)\/\d+/.exec(ref)
    return m ? this.api.exists(m[1] as string, ref).catch(() => false) : false
  }
}
