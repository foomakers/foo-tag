import { replyThreadTs } from '@learnn/shared'
import { type SlackMessageChange, type SlackMessageEvent } from './events.js'
import { type Db } from '@learnn/storage-sqlite'

export interface PersistResult {
  /** False when the same (team, channel, event) was already recorded (a retry). */
  isNew: boolean
}

/** The raw event log: every delivery is written here before the ack. */
export interface RawEventStore {
  persist(event: SlackMessageEvent | SlackMessageChange, payload?: object): PersistResult
  deferRefusal(event: SlackMessageEvent): void
  /** Atomically take the original thread for one retry. */
  claimRefusal(event: SlackMessageEvent): string | undefined
}

export interface ChangeEventStore extends RawEventStore {
  processPendingChange(
    change: SlackMessageChange,
    process: (change: SlackMessageChange) => Promise<void>,
  ): Promise<void>
}

// Stores share one service connection. In-flight claims expire on process exit.
const inFlight = new WeakMap<Db, Map<number, Promise<void>>>()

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
    if (!row) return
    const active = inFlight.get(this.db) ?? new Map<number, Promise<void>>()
    inFlight.set(this.db, active)
    const run = async () => {
      await process(change)
      this.db.prepare('UPDATE raw_events SET change_pending = 0 WHERE id = ?').run(row.id)
    }
    // Each duplicate waits its turn and runs only if the previous attempt failed.
    const previous = active.get(row.id)
    const attempt = previous ? previous.catch(run) : Promise.resolve().then(run)
    active.set(row.id, attempt)
    try {
      await attempt
    } finally {
      if (active.get(row.id) === attempt) active.delete(row.id)
    }
  }

  deferRefusal(event: SlackMessageEvent): void {
    this.db
      .prepare(
        `INSERT INTO pending_refusals (team_id, channel_id, event_id, thread_ts)
         VALUES (?, ?, ?, ?) ON CONFLICT DO NOTHING`,
      )
      .run(event.teamId, event.channelId, event.eventId, replyThreadTs(event))
  }

  claimRefusal(event: SlackMessageEvent): string | undefined {
    return this.db
      .prepare(
        `DELETE FROM pending_refusals WHERE team_id = ? AND channel_id = ? AND event_id = ?
         RETURNING thread_ts`,
      )
      .pluck()
      .get(event.teamId, event.channelId, event.eventId) as string | undefined
  }
}
