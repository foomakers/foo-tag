import {
  assertWriteOperation,
  writeIdentity,
  type CommentInput,
  type ConnectorWrite,
  type CreateIssueInput,
  type GitHubWriteApi,
  type GitHubWriteOperation,
  type UpdateIssueInput,
  type WritePayload,
  type WrittenIssue,
} from './github-write.js'

/**
 * A request the connector hands to the credential proxy. It carries the
 * operation, the idempotency identity and the payload — never a credential. The
 * proxy, which runs in the service and holds the key, enforces the
 * allowed-operation list and performs the real call (AC-1, AC-3).
 */
export interface ProxyRequest {
  readonly operation: GitHubWriteOperation
  readonly idempotencyKey: string
  readonly payload: WritePayload
}

/** The proxy's reply, mirroring the connector's typed outcomes. */
export type ProxyResponse =
  | { ok: true; value: WrittenIssue }
  | { ok: false; reason: 'refused'; detail?: string }
  | { ok: false; reason: 'missing'; detail?: string }
  | { ok: false; reason: 'unavailable'; detail?: string }

/**
 * The credential proxy seam, reached over a local socket in production. The
 * sandbox holds only this interface; the GitHub key never leaves the service.
 */
export interface CredentialProxy {
  execute(request: ProxyRequest): Promise<ProxyResponse>
}

/**
 * A GitHub write connector that reaches GitHub ONLY through the credential
 * proxy. It holds no token: the single way to effect a write is `proxy.execute`,
 * which structurally guarantees AC-1 (no GitHub key in the sandbox). Every
 * method derives the connector's idempotency identity and defends the write
 * allow-list before the request leaves (the proxy enforces it again, AC-3).
 */
export class ProxyGitHubWriteApi implements GitHubWriteApi {
  constructor(private readonly proxy: CredentialProxy) {}

  private async send(payload: WritePayload): Promise<ConnectorWrite<WrittenIssue>> {
    // Defence in depth: only write operations ever reach the proxy.
    assertWriteOperation(payload.operation)
    const response = await this.proxy.execute({
      operation: payload.operation,
      idempotencyKey: writeIdentity(payload),
      payload,
    })
    return response
  }

  updateIssue(input: UpdateIssueInput): Promise<ConnectorWrite<WrittenIssue>> {
    return this.send({ operation: 'updateIssue', input })
  }

  createIssue(input: CreateIssueInput): Promise<ConnectorWrite<WrittenIssue>> {
    return this.send({ operation: 'createIssue', input })
  }

  comment(input: CommentInput): Promise<ConnectorWrite<WrittenIssue>> {
    return this.send({ operation: 'comment', input })
  }
}
