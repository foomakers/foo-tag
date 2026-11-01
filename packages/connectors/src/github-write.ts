import { createHash } from 'node:crypto'
import type { RepoRef } from './github.js'

/**
 * Result of a write connector call. A write either succeeds with the written
 * issue, or fails with a typed reason so the caller takes the integrity/fallback
 * path instead of catching an opaque throw:
 *  - `refused`     the credential proxy's allowed-operation list does not permit
 *                  the operation (AC-3) — no call reached the tool, no partial write.
 *  - `missing`     the update target does not exist or is closed (AC boundary) —
 *                  a recorded failure, never a blind create.
 *  - `unavailable` the tool API errored / timed out (edge case).
 */
export type ConnectorWrite<T> =
  | { ok: true; value: T }
  | { ok: false; reason: 'refused'; detail?: string }
  | { ok: false; reason: 'missing'; detail?: string }
  | { ok: false; reason: 'unavailable'; detail?: string }

/**
 * The explicit write operations the GitHub connector is allowed to perform
 * (CN-01..04, Tool Connectivity): update an issue, create an issue, comment.
 * Everything outside this list is rejected — there is no other mutation path.
 */
export const GITHUB_WRITE_OPERATIONS = ['updateIssue', 'createIssue', 'comment'] as const
export type GitHubWriteOperation = (typeof GITHUB_WRITE_OPERATIONS)[number]

const WRITE_OPERATION_SET: ReadonlySet<string> = new Set(GITHUB_WRITE_OPERATIONS)

/** True only for an operation in the explicit write allow-list. */
export function isWriteOperation(op: string): op is GitHubWriteOperation {
  return WRITE_OPERATION_SET.has(op)
}

/** Reject any operation not in the write allow-list. */
export function assertWriteOperation(op: string): asserts op is GitHubWriteOperation {
  if (!isWriteOperation(op)) {
    throw new Error(`github connector write operation not allowed: ${op}`)
  }
}

/** Update an existing issue's body (and optionally its title). */
export interface UpdateIssueInput {
  repo: RepoRef
  issueNumber: number
  body: string
  title?: string
}

/** Create a new issue. */
export interface CreateIssueInput {
  repo: RepoRef
  title: string
  body: string
}

/** Add a comment to an existing issue. */
export interface CommentInput {
  repo: RepoRef
  issueNumber: number
  body: string
}

/** The written issue, reduced to what a result/link needs. */
export interface WrittenIssue {
  number: number
  url: string
}

/** Payload of a write, discriminated by its operation. */
export type WritePayload =
  | { operation: 'updateIssue'; input: UpdateIssueInput }
  | { operation: 'createIssue'; input: CreateIssueInput }
  | { operation: 'comment'; input: CommentInput }

/**
 * The write surface of the GitHub connector. It carries NO credential: every
 * implementation reaches the tool only through the credential proxy (AC-1), so
 * no GitHub key is placed in the sandbox.
 */
export interface GitHubWriteApi {
  updateIssue(input: UpdateIssueInput): Promise<ConnectorWrite<WrittenIssue>>
  createIssue(input: CreateIssueInput): Promise<ConnectorWrite<WrittenIssue>>
  comment(input: CommentInput): Promise<ConnectorWrite<WrittenIssue>>
}

/**
 * The connector's idempotency identity for a write (Tool Connectivity owns
 * idempotency identities, External Operations Integrity consumes them). The same
 * logical write derives the same key, so a retry after an API error reuses the
 * identity and never duplicates the effect (edge case: system errors).
 */
export function writeIdentity(payload: WritePayload): string {
  const repoKey = (r: RepoRef): string => `${r.owner}/${r.name}`
  let canonical: string
  switch (payload.operation) {
    case 'updateIssue': {
      const { repo, issueNumber, body, title } = payload.input
      canonical = `updateIssue:${repoKey(repo)}#${issueNumber}:${title ?? ''}:${body}`
      break
    }
    case 'createIssue': {
      const { repo, title, body } = payload.input
      canonical = `createIssue:${repoKey(repo)}:${title}:${body}`
      break
    }
    case 'comment': {
      const { repo, issueNumber, body } = payload.input
      canonical = `comment:${repoKey(repo)}#${issueNumber}:${body}`
      break
    }
  }
  return `github:${createHash('sha256').update(canonical).digest('hex').slice(0, 32)}`
}
