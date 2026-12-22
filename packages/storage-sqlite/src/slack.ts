import type { PersistResult, RawEventKey, RawEventStore, SlackStore } from '@learnn/shared'
import type { Db } from './open.js'

// Receipts from earlier releases stay deduplicated.
export const CHANGE_PENDING = 'change_pending INTEGER NOT NULL DEFAULT 0'

/** The slack context's tables; part of {@link MIGRATIONS}, applied on every open. */
export const SLACK_MIGRATIONS: readonly string[] = [
  `CREATE TABLE IF NOT EXISTS raw_events (
     id INTEGER PRIMARY KEY AUTOINCREMENT,
     team_id TEXT NOT NULL,
     channel_id TEXT NOT NULL,
     event_id TEXT NOT NULL,
     payload TEXT NOT NULL,
     received_at TEXT NOT NULL DEFAULT (datetime('now')),
     ${CHANGE_PENDING},
     UNIQUE (team_id, channel_id, event_id)
   )`,
  `CREATE TABLE IF NOT EXISTS pending_refusals (
     team_id TEXT NOT NULL,
     channel_id TEXT NOT NULL,
     event_id TEXT NOT NULL,
     thread_ts TEXT NOT NULL,
     PRIMARY KEY (team_id, channel_id, event_id)
   )`,
]

const KEY = 'team_id = ? AND channel_id = ? AND event_id = ?'
const key = (k: RawEventKey) => [k.teamId, k.channelId, k.eventId] as const

/** SQLite-backed raw event log; dedup is the UNIQUE(team, channel, event) key. */
export class SqliteRawEventStore implements RawEventStore {
  constructor(private readonly db: Db) {}

  async persist(k: RawEventKey, payload: object, changePending: boolean): Promise<PersistResult> {
    const result = this.db
      .prepare(
        `INSERT OR IGNORE INTO raw_events (team_id, channel_id, event_id, payload, change_pending)
         VALUES (?, ?, ?, ?, ?)`,
      )
      .run(...key(k), JSON.stringify(payload), Number(changePending))
    return { isNew: result.changes === 1 }
  }

  async isChangePending(k: RawEventKey): Promise<boolean> {
    return (
      this.db
        .prepare(`SELECT 1 FROM raw_events WHERE ${KEY} AND change_pending = 1`)
        .get(...key(k)) !== undefined
    )
  }

  async clearChangePending(k: RawEventKey): Promise<void> {
    this.db
      .prepare(`UPDATE raw_events SET change_pending = 0 WHERE ${KEY} AND change_pending = 1`)
      .run(...key(k))
  }

  async deferRefusal(k: RawEventKey, threadTs: string): Promise<void> {
    this.db
      .prepare(
        `INSERT INTO pending_refusals (team_id, channel_id, event_id, thread_ts)
         VALUES (?, ?, ?, ?) ON CONFLICT DO NOTHING`,
      )
      .run(...key(k), threadTs)
  }

  async claimRefusal(k: RawEventKey): Promise<string | undefined> {
    return this.db
      .prepare(`DELETE FROM pending_refusals WHERE ${KEY} RETURNING thread_ts`)
      .pluck()
      .get(...key(k)) as string | undefined
  }
}

/** The slack ports over one database (tables come with {@link MIGRATIONS}). */
export function slackStore(db: Db): SlackStore {
  return { rawEvents: new SqliteRawEventStore(db) }
}
