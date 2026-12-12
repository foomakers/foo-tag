import type { Db } from '@learnn/shared'
import type { SlackMessageChange, SlackMessageEvent } from './events.js'

export interface PersistResult {
  /** False when the same (team, channel, event) was already recorded (a retry). */
  isNew: boolean
}

/** The raw event log: every delivery is written here before the ack. */
export interface RawEventStore {
  persist(event: SlackMessageEvent | SlackMessageChange, payload?: object): PersistResult
}

export interface ChangeEventStore extends RawEventStore {
  processPendingChange(
    change: SlackMessageChange,
    process: (change: SlackMessageChange) => Promise<void>,
  ): Promise<void>
}

// Stores share one service connection. In-flight claims expire on process exit.
const inFlight = new WeakMap<Db, Set<number>>()

/** SQLite-backed raw event log; dedup is the UNIQUE(team, channel, event) key. */
export class SqliteRawEventStore implements ChangeEventStore {
  constructor(private readonly db: Db) {}

  persist(event: SlackMessageEvent | SlackMessageChange, payload: object = event): PersistResult {
    const result = this.db
      .prepare(
        `INSERT OR IGNORE INTO raw_events (team_id, channel_id, event_id, payload, change_pending)
         VALUES (?, ?, ?, ?, ?)`,
      )
      .run(
        event.teamId,
        event.channelId,
        event.eventId,
        JSON.stringify(payload),
        Number('kind' in event),
      )
    return { isNew: result.changes === 1 }
  }

  async processPendingChange(
    change: SlackMessageChange,
    process: (change: SlackMessageChange) => Promise<void>,
  ): Promise<void> {
    const row = this.db
      .prepare(
        `SELECT id FROM raw_events
         WHERE team_id = ? AND channel_id = ? AND event_id = ? AND change_pending = 1`,
      )
      .get(change.teamId, change.channelId, change.eventId) as { id: number } | undefined
    const active = inFlight.get(this.db) ?? new Set<number>()
    if (!row || active.has(row.id)) return
    inFlight.set(this.db, active)
    active.add(row.id)
    try {
      await process(change)
      this.db.prepare('UPDATE raw_events SET change_pending = 0 WHERE id = ?').run(row.id)
    } finally {
      active.delete(row.id)
    }
  }
}
