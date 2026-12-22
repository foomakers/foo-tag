import { toAuditRecord, type AuditRecord, type AuditSink } from './audit.js'
import { type Db } from '@learnn/storage-sqlite'

/** SQLite-backed audit sink. Table has no body column. */
export class SqliteAuditSink implements AuditSink {
  private readonly insert
  constructor(db: Db) {
    db.exec(
      'CREATE TABLE IF NOT EXISTS proxy_audit (method TEXT NOT NULL, path TEXT NOT NULL, outcome TEXT NOT NULL, bytes INTEGER)',
    )
    this.insert = db.prepare(
      'INSERT INTO proxy_audit (method, path, outcome, bytes) VALUES (@method, @path, @outcome, @bytes)',
    )
  }
  record(entry: AuditRecord): void {
    const e = toAuditRecord(entry)
    this.insert.run({ method: e.method, path: e.path, outcome: e.outcome, bytes: e.bytes ?? null })
  }
}
