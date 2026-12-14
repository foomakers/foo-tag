export type AuditOutcome =
  | 'ok'
  | 'rejected-auth'
  | 'rejected-grant'
  | 'rejected-no-key'
  | 'upstream-error'

/** Proxy audit row. Deliberately has no body field: bodies are never recorded. */
export interface AuditRecord {
  readonly method: string
  readonly path: string
  readonly outcome: AuditOutcome
  readonly bytes?: number
}

export interface AuditSink {
  record(entry: AuditRecord): void
}

/** Keeps only the typed fields, so extra properties (e.g. a body) can never leak in. */
export const toAuditRecord = (e: AuditRecord): AuditRecord => ({
  method: e.method,
  path: e.path,
  outcome: e.outcome,
  ...(e.bytes === undefined ? {} : { bytes: e.bytes }),
})

export class InMemoryAuditSink implements AuditSink {
  readonly records: AuditRecord[] = []
  record(entry: AuditRecord): void {
    this.records.push(toAuditRecord(entry))
  }
}
