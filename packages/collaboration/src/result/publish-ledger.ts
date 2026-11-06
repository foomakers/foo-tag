import type { Db } from '@learnn/shared'

/**
 * The post-once ledger: a run's final result is accepted once (collaboration
 * reliability). A re-delivery of the same run finds it already recorded and does
 * not post a second message.
 */
export interface PublishLedger {
  /** True when the run's result was already published. */
  has(runId: string): boolean
  /** Record the run as published (idempotent). */
  record(runId: string): void
}

/** Owns its own table; applied idempotently so `:memory:` tests match production. */
export const PUBLISH_LEDGER_MIGRATION = `CREATE TABLE IF NOT EXISTS published_results (
   run_id TEXT PRIMARY KEY,
   published_at TEXT NOT NULL DEFAULT (datetime('now'))
 )`

/** Apply the ledger schema to an open database. */
export function runPublishLedgerMigration(db: Db): void {
  db.exec(PUBLISH_LEDGER_MIGRATION)
}

/** SQLite-backed post-once ledger. */
export class SqlitePublishLedger implements PublishLedger {
  constructor(private readonly db: Db) {}

  has(runId: string): boolean {
    const row = this.db
      .prepare(`SELECT 1 AS present FROM published_results WHERE run_id = ?`)
      .get(runId) as { present: number } | undefined
    return row !== undefined
  }

  record(runId: string): void {
    this.db.prepare(`INSERT OR IGNORE INTO published_results (run_id) VALUES (?)`).run(runId)
  }
}
