import { QUEUED_PARTICIPANTS_SCHEMA } from '../participants.js'
import type { ConversationKey } from '../input.js'
import { tableColumns, type Db } from '@learnn/shared'

/**
 * The post-once ledger: a run's final result is accepted once (collaboration
 * reliability). A re-delivery of the same run finds it already recorded and does
 * not post a second message.
 */
export interface PublishLedger {
  /** True when the run's result was already published. */
  has(runId: string): boolean
  /** Record the run as published (idempotent). */
  record(runId: string, refinement?: ConversationKey): void
}

/** Owns its own table; applied idempotently so `:memory:` tests match production. */
export const PUBLISH_LEDGER_MIGRATION = `CREATE TABLE IF NOT EXISTS published_results (
   run_id TEXT PRIMARY KEY,
   published_at TEXT NOT NULL DEFAULT (datetime('now'))
 )`

/** Apply the ledger schema to an open database. */
export function runPublishLedgerMigration(db: Db): void {
  db.exec(PUBLISH_LEDGER_MIGRATION)
  db.exec(QUEUED_PARTICIPANTS_SCHEMA)
  db.exec(`CREATE TABLE IF NOT EXISTS collaborative_refinements (
    team_id TEXT NOT NULL, channel_id TEXT NOT NULL, thread_ts TEXT NOT NULL,
    PRIMARY KEY (team_id, channel_id, thread_ts))`)
}

export function readCollaborativeRefinements(db: Db): number {
  if (!tableColumns(db, 'collaborative_refinements').length) return 0
  return db.prepare('SELECT COUNT(*) FROM collaborative_refinements').pluck().get() as number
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

  record(runId: string, refinement?: ConversationKey): void {
    this.db.transaction(() => {
      const row = this.db
        .prepare('INSERT OR IGNORE INTO published_results (run_id) VALUES (?)')
        .run(runId)
      if (!row.changes || !refinement) return
      this.db
        .prepare(
          `INSERT OR IGNORE INTO collaborative_refinements
        SELECT @teamId, @channelId, @threadTs WHERE (
          SELECT COUNT(*) FROM (
            SELECT author_id FROM inputs
              WHERE team_id = @teamId AND channel_id = @channelId AND thread_ts = @threadTs AND author_id <> ''
            UNION SELECT author_id FROM queued_participants
              WHERE team_id = @teamId AND channel_id = @channelId AND thread_ts = @threadTs
          )
        ) > 1`,
        )
        .run({ ...refinement })
    })()
  }
}
