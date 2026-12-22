import type { ProxyAuditOutcome, ProxyAuditRecord, ProxyAuditSink } from '@learnn/shared'

export type AuditOutcome = ProxyAuditOutcome
/** Proxy audit row. Deliberately has no body field: bodies are never recorded. */
export type AuditRecord = ProxyAuditRecord
export type AuditSink = ProxyAuditSink

/** Keeps only the typed fields, so extra properties (e.g. a body) can never leak in. */
export const toAuditRecord = (e: AuditRecord): AuditRecord => ({
  method: e.method,
  path: e.path,
  outcome: e.outcome,
  ...(e.bytes === undefined ? {} : { bytes: e.bytes }),
})

export class InMemoryAuditSink implements AuditSink {
  readonly records: AuditRecord[] = []
  async record(entry: AuditRecord): Promise<void> {
    this.records.push(toAuditRecord(entry))
  }
}
