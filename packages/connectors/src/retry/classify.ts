/** `revoked`: persistent auth failure (fail fast). `transient`: worth a backoff retry. */
export type FailureClass = 'transient' | 'revoked'

/** Per-connector status → class overrides (e.g. a tool that returns 401 transiently). */
export type ClassOverrides = Readonly<Record<number, FailureClass>>

/** Normalized connector failure: an HTTP status when there was a response, none for network errors. */
export interface ConnectorFailure {
  readonly status?: number
  readonly retryAfter?: string | null
}

/** Read the status off any thrown value; never reads or exposes credentials. */
export function failureStatus(error: unknown): number | undefined {
  const status = (error as { status?: unknown } | null | undefined)?.status
  return typeof status === 'number' ? status : undefined
}

/** 401/403 → `revoked`; 429/503/5xx/network/unknown → `transient`; overrides win. */
export function classifyFailure(error: unknown, overrides: ClassOverrides = {}): FailureClass {
  const status = failureStatus(error)
  if (status === undefined) return 'transient'
  return overrides[status] ?? (status === 401 || status === 403 ? 'revoked' : 'transient')
}

/** The error connector clients throw for an HTTP failure: status plus the raw `Retry-After`. */
export class ConnectorError extends Error {
  constructor(
    readonly status: number,
    readonly retryAfter?: string | null | undefined,
  ) {
    super(`connector request failed: HTTP ${status}`)
  }
}
