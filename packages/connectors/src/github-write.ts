import { assertWriteOperation, classifyWriteError, type WriteConnector } from './write.js'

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
    scope: { issueNumber?: number | undefined },
  ): Promise<string | undefined>
  /** True when `url` is an existing artifact in `repo`. */
  exists(repo: string, url: string): Promise<boolean>
}

const markerOf = (key: string) => `<!-- idempotency-key:${key} -->`
const withMarker = (body: string, key?: string) => (key ? `${body}\n\n${markerOf(key)}` : body)

interface GitHubInput {
  repo: string
  title?: string
  body: string
  number?: number
}

/** GitHub has no native idempotency key: a body marker carries it and `reconcile` looks it up. */
export class GitHubWriteConnector implements WriteConnector {
  readonly operations: readonly string[] = GITHUB_WRITE_OPERATIONS

  constructor(private readonly api: GitHubWriteApi) {}

  async execute({ op, input, idempotencyKey }: Parameters<WriteConnector['execute']>[0]) {
    assertWriteOperation(this, op)
    const { repo, title, body, number } = input as unknown as GitHubInput
    // Same key already landed (retry after a lost response): return it, never write twice.
    if (idempotencyKey) {
      const landed = await this.api.findByMarker(repo, markerOf(idempotencyKey), {
        issueNumber: number,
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

  async reconcile({ op, input, idempotencyKey }: Parameters<WriteConnector['reconcile']>[0]) {
    assertWriteOperation(this, op)
    if (!idempotencyKey) return { outcome: 'unresolved' as const }
    const { repo, number } = input as unknown as GitHubInput
    try {
      const found = await this.api.findByMarker(repo, markerOf(idempotencyKey), {
        issueNumber: number,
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
