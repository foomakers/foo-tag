import {
  writeIdentity,
  type ConnectorWrite,
  type GitHubWriteApi,
  type RepoRef,
  type WritePayload,
  type WrittenIssue,
} from '@learnn/connectors'
import { recordedWrite, type OperationsStore } from '@learnn/integrity'

/** Where the refined result lands: an existing issue (update) or a new one. */
export type RefinementTarget =
  | { kind: 'update'; issueNumber: number }
  | { kind: 'create'; title: string }

export interface RefinementWriteRequest {
  /** Repository bound to the channel (#43); writes never cross to another repo. */
  repo: RepoRef
  /** The refined issue body produced by the sandbox job. */
  refinedBody: string
  target: RefinementTarget
}

export interface RefinementWriteDeps {
  /** Proxy-backed write connector — no GitHub key in the sandbox (AC-1). */
  writeApi: GitHubWriteApi
  /** The operations ledger — a row is written before every external call (AC-2). */
  operations: OperationsStore
}

/**
 * Outcome of the refinement write. On success the link to the updated/created
 * issue is returned for the Slack thread (AC-4, posted by #30). Failures are
 * typed so the job reports them (no partial write, no blind create).
 */
export type RefinementWriteResult =
  | { ok: true; issue: WrittenIssue; link: string }
  | { ok: false; reason: 'invalid-input' | 'refused' | 'missing' | 'unavailable'; detail?: string }

/** A refined body with no visible content is a malformed input — never written. */
function isBlank(body: string): boolean {
  return body.trim().length === 0
}

/** Build a typed failure, omitting `detail` when absent (exactOptionalProps). */
function failure(
  reason: 'invalid-input' | 'refused' | 'missing' | 'unavailable',
  detail?: string,
): RefinementWriteResult {
  return detail === undefined ? { ok: false, reason } : { ok: false, reason, detail }
}

function payloadFor(req: RefinementWriteRequest): WritePayload {
  if (req.target.kind === 'update') {
    return {
      operation: 'updateIssue',
      input: { repo: req.repo, issueNumber: req.target.issueNumber, body: req.refinedBody },
    }
  }
  return {
    operation: 'createIssue',
    input: { repo: req.repo, title: req.target.title, body: req.refinedBody },
  }
}

function targetLabel(repo: RepoRef, target: RefinementTarget): string {
  const base = `${repo.owner}/${repo.name}`
  return target.kind === 'update' ? `${base}#${target.issueNumber}` : `${base} (new)`
}

async function runConnector(
  api: GitHubWriteApi,
  payload: WritePayload,
): Promise<ConnectorWrite<WrittenIssue>> {
  switch (payload.operation) {
    case 'updateIssue':
      return api.updateIssue(payload.input)
    case 'createIssue':
      return api.createIssue(payload.input)
    case 'comment':
      return api.comment(payload.input)
  }
}

/**
 * Write a refined issue through the credential proxy, recording an operations
 * row before the call (AC-1, AC-2). The path is a single vertical slice:
 *  - a blank/malformed body is rejected with a recorded `failed` row and NO call
 *    to the tool (edge: invalid input);
 *  - a proxy refusal (AC-3) and an outage are surfaced as typed failures with the
 *    row marked failed — no partial write;
 *  - an update whose target is missing/closed falls back to a recorded failure,
 *    never a blind create (edge: boundary condition);
 *  - on success the issue link is returned for the thread (AC-4, #30 posts it).
 */
function rejectInvalidBody(
  operations: OperationsStore,
  operation: string,
  target: string,
): RefinementWriteResult {
  // Record the attempt as failed without ever calling the tool (edge: invalid input).
  const row = operations.record({
    connector: 'github',
    operation,
    idempotencyKey: `github:invalid:${target}:${Date.now()}`,
    target,
  })
  operations.markFailed(row.id, 'empty or malformed refined body')
  return { ok: false, reason: 'invalid-input', detail: 'empty or malformed refined body' }
}

export async function writeRefinedIssue(
  deps: RefinementWriteDeps,
  req: RefinementWriteRequest,
): Promise<RefinementWriteResult> {
  const target = targetLabel(req.repo, req.target)
  const operation = req.target.kind === 'update' ? 'updateIssue' : 'createIssue'

  if (isBlank(req.refinedBody)) return rejectInvalidBody(deps.operations, operation, target)

  const payload = payloadFor(req)
  let connectorResult: ConnectorWrite<WrittenIssue> | undefined
  const { result } = await recordedWrite(
    deps.operations,
    { connector: 'github', operation, idempotencyKey: writeIdentity(payload), target },
    async () => {
      connectorResult = await runConnector(deps.writeApi, payload)
      if (connectorResult.ok) return { ok: true, result: JSON.stringify(connectorResult.value) }
      const d = connectorResult.detail ? `: ${connectorResult.detail}` : ''
      return { ok: false, detail: `${connectorResult.reason}${d}` }
    },
  )

  if (result.ok && connectorResult?.ok) {
    return { ok: true, issue: connectorResult.value, link: connectorResult.value.url }
  }
  // Dedup replay: the identity already succeeded, the tool was not called again;
  // return the stored issue (no duplicate effect).
  if (result.ok && result.result) {
    const issue = JSON.parse(result.result) as WrittenIssue
    return { ok: true, issue, link: issue.url }
  }
  // Mirror the connector's typed reason; the ledger row is already `failed`.
  if (connectorResult && !connectorResult.ok) {
    return failure(connectorResult.reason, connectorResult.detail)
  }
  return failure('unavailable', result.detail)
}
