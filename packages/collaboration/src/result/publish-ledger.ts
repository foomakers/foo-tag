import { QUEUED_PARTICIPANTS_SCHEMA } from '../participants.js'
import type { ConversationKey } from '../input.js'
import { tableColumns, type Db } from '@learnn/storage-sqlite'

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
  /** Retry only a pending measurement. Never re-publish or add later participants. */
  retryMeasurement?(runId: string): void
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
  db.exec(`CREATE TABLE IF NOT EXISTS pending_refinements (
    run_id TEXT PRIMARY KEY, team_id TEXT NOT NULL, channel_id TEXT NOT NULL, thread_ts TEXT NOT NULL,
    last_input INTEGER NOT NULL, last_queued INTEGER NOT NULL)`)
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
    // The channel already accepted this post. Commit its receipt before any metric query.
    const row = this.db
      .prepare('INSERT OR IGNORE INTO published_results (run_id) VALUES (?)')
      .run(runId)
    if (!row.changes || !refinement) return
    try {
      this.db
        .prepare(
          `INSERT INTO pending_refinements
        (run_id, team_id, channel_id, thread_ts, last_input, last_queued)
        VALUES (@runId, @teamId, @channelId, @threadTs,
          (SELECT coalesce(max(id), 0) FROM inputs),
          (SELECT coalesce(max(rowid), 0) FROM queued_participants))`,
        )
        .run({ runId, ...refinement })
    } catch {
      // No safe participant boundary to replay. The publication still stands.
      return
    }
    this.retryMeasurement(runId)
  }

  retryMeasurement(runId: string): void {
    try {
      this.db.transaction(() => {
        this.db
          .prepare(
            `INSERT OR IGNORE INTO collaborative_refinements (team_id, channel_id, thread_ts)
          SELECT p.team_id, p.channel_id, p.thread_ts FROM pending_refinements p
          WHERE p.run_id = ? AND (
            SELECT COUNT(*) FROM (
              SELECT author_id FROM inputs
                WHERE team_id = p.team_id AND channel_id = p.channel_id AND thread_ts = p.thread_ts
                  AND id <= p.last_input AND author_id <> ''
              UNION SELECT author_id FROM queued_participants
                WHERE team_id = p.team_id AND channel_id = p.channel_id AND thread_ts = p.thread_ts
                  AND rowid <= p.last_queued AND author_id <> ''
            )
          ) > 1`,
          )
          .run(runId)
        this.db.prepare('DELETE FROM pending_refinements WHERE run_id = ?').run(runId)
      })()
    } catch {
      // Leave the snapshot pending for redelivery after the metric store recovers.
    }
  }
}
