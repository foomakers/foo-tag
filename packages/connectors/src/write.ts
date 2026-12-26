/** Outcome of reconciling an `uncertain` write against the external side. Never writes. */
export type ReconcileResult =
  | { readonly outcome: 'succeeded'; readonly externalRef: string }
  | { readonly outcome: 'failed' }
  | { readonly outcome: 'unresolved' }

/** Verdict of `classifyError`: `uncertain` blocks replay; `failed` means "not written". */
export type WriteErrorClass = 'uncertain' | 'failed'

export interface WriteRequest {
  readonly op: string
  readonly input: Readonly<Record<string, unknown>>
  /** Stable across execute / reconcile / retry; absent for key-less tools. */
  readonly idempotencyKey?: string
  /** ISO time the operation was recorded `planned`; lower bound for any external lookup. */
  readonly plannedAt?: string
}

/** Per-tool write seam: explicit allow-list, anti-corruption over the external API. */
export interface WriteConnector {
  readonly operations: readonly string[]
  /**
   * True when the target has no native idempotency: the key is only a best-effort lookup
   * handle, so an `uncertain` write can never be retried safely (use `link`).
   */
  readonly keyless?: boolean
  /** No read can confirm a reference: `link` is refused for this target. */
  readonly unverifiable?: boolean
  /** The target requires a Connector key that is absent from the operator environment. */
  readonly keyMissing?: boolean
  execute(req: WriteRequest): Promise<{ readonly externalRef: string }>
  classifyError(error: unknown): WriteErrorClass
  reconcile(req: WriteRequest): Promise<ReconcileResult>
  /** True when `ref` names a real artifact of `op` on the external side (guards `link`). */
  verifyRef(op: string, ref: string): Promise<boolean>
}

export function assertWriteOperation(connector: Pick<WriteConnector, 'operations'>, op: string) {
  if (!connector.operations.includes(op))
    throw new Error(`connector write operation not allowed: ${op}`)
}

/**
 * Default taxonomy: only an explicit client rejection (HTTP 4xx other than 408/429)
 * proves "not written". Everything else — no response, 5xx, timeout, unknown — is `uncertain`.
 */
export function classifyWriteError(error: unknown): WriteErrorClass {
  const status = (error as { status?: unknown } | null)?.status
  if (
    typeof status === 'number' &&
    status >= 400 &&
    status < 500 &&
    status !== 408 &&
    status !== 429
  )
    return 'failed'
  return 'uncertain'
}

/** Input rejected before any external call: provably nothing was written, hence `failed`. */
export function invalidInput(message: string): Error {
  return Object.assign(new Error(`invalid input: ${message}`), { status: 400 })
}

export const isNonEmptyString = (v: unknown): v is string => typeof v === 'string' && v !== ''
