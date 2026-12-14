import type { Db } from '@learnn/shared'
import { replyThreadTs, type SlackMessageEvent } from './events.js'

export interface PersistResult {
  /** False when the same (team, channel, event) was already recorded (a retry). */
  isNew: boolean
}

/** The raw event log: every delivery is written here before the ack. */
export interface RawEventStore {
  persist(event: SlackMessageEvent): PersistResult
  deferRefusal(event: SlackMessageEvent): void
  /** Atomically take the original thread for one retry. */
  claimRefusal(event: SlackMessageEvent): string | undefined
}

/** SQLite-backed raw event log; dedup is the UNIQUE(team, channel, event) key. */
export class SqliteRawEventStore implements RawEventStore {
  constructor(private readonly db: Db) {}

  persist(event: SlackMessageEvent): PersistResult {
    const result = this.db
      .prepare(
        `INSERT OR IGNORE INTO raw_events (team_id, channel_id, event_id, payload)
         VALUES (?, ?, ?, ?)`,
      )
      .run(event.teamId, event.channelId, event.eventId, JSON.stringify(event))
    return { isNew: result.changes === 1 }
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
