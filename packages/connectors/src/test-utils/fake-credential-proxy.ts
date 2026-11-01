import {
  GITHUB_WRITE_OPERATIONS,
  isWriteOperation,
  type GitHubWriteOperation,
} from '../github-write.js'
import type { CredentialProxy, ProxyRequest, ProxyResponse } from '../credential-proxy.js'

/** A seeded issue the fake proxy can update/comment on. */
export interface FakeProxyIssue {
  number: number
  state?: 'open' | 'closed'
  url?: string
}

export interface FakeCredentialProxyOptions {
  /**
   * Operations the proxy's allow-list permits. Defaults to the full GitHub write
   * list; narrow it to prove a refusal (AC-3).
   */
  allowedOperations?: GitHubWriteOperation[]
  /** Issues present before the test; an update/comment to any other is `missing`. */
  issues?: FakeProxyIssue[]
  /** Simulate an API outage/timeout for every call. */
  unavailable?: boolean
  /** Base URL used to synthesise issue links. */
  baseUrl?: string
}

/**
 * In-memory credential proxy for tests. It holds a (fake) key internally — the
 * connector never sees it — enforces the allowed-operation list, models a
 * missing/closed update target, and DEDUPLICATES by idempotency key so a retry
 * of a succeeded write produces no second effect (edge case: no silent
 * duplicate). Every call is recorded for ordering/allow-list assertions.
 */
export class FakeCredentialProxy implements CredentialProxy {
  readonly calls: ProxyRequest[] = []
  /** Issue numbers actually created, in order — a duplicate would show here. */
  readonly created: number[] = []
  private readonly secretKey = 'service-only-github-key'
  private readonly allowed: ReadonlySet<string>
  private readonly issues: Map<number, FakeProxyIssue>
  private readonly baseUrl: string
  private readonly completed = new Map<string, ProxyResponse>()
  private nextNumber = 1000

  constructor(private readonly opts: FakeCredentialProxyOptions = {}) {
    this.allowed = new Set(opts.allowedOperations ?? [...GITHUB_WRITE_OPERATIONS])
    this.issues = new Map((opts.issues ?? []).map(i => [i.number, { state: 'open', ...i }]))
    this.baseUrl = (opts.baseUrl ?? 'https://github.com/learnn-com/learnn-tag/issues').replace(
      /\/+$/,
      '',
    )
  }

  async execute(request: ProxyRequest): Promise<ProxyResponse> {
    this.calls.push(request)

    // Allow-list enforcement lives in the proxy (AC-3): refuse, no call happens.
    if (!isWriteOperation(request.operation) || !this.allowed.has(request.operation)) {
      return {
        ok: false,
        reason: 'refused',
        detail: `operation not permitted: ${request.operation}`,
      }
    }

    // Idempotency: a key whose effect already landed is not repeated.
    const prior = this.completed.get(request.idempotencyKey)
    if (prior) return prior

    if (this.opts.unavailable) {
      return { ok: false, reason: 'unavailable', detail: 'simulated outage' }
    }

    const response = this.perform(request)
    if (response.ok) this.completed.set(request.idempotencyKey, response)
    return response
  }

  private perform(request: ProxyRequest): ProxyResponse {
    // The key stays in the service; it never crosses to the connector/sandbox.
    void this.secretKey
    const { payload } = request
    if (payload.operation === 'createIssue') {
      const number = this.nextNumber++
      this.issues.set(number, { number, state: 'open' })
      this.created.push(number)
      return { ok: true, value: { number, url: `${this.baseUrl}/${number}` } }
    }
    const number = payload.input.issueNumber
    const issue = this.issues.get(number)
    if (!issue) return { ok: false, reason: 'missing', detail: `issue #${number} not found` }
    if (issue.state === 'closed') {
      return { ok: false, reason: 'missing', detail: `issue #${number} is closed` }
    }
    return { ok: true, value: { number, url: issue.url ?? `${this.baseUrl}/${number}` } }
  }
}
