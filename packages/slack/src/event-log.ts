import type { Db } from '@learnn/shared'
import type { SlackMessageChange, SlackMessageEvent } from './events.js'

export interface PersistResult {
  /** False when the same (team, channel, event) was already recorded (a retry). */
  isNew: boolean
}

/** The raw event log: every delivery is written here before the ack. */
export interface RawEventStore {
  persist(event: SlackMessageEvent | SlackMessageChange): PersistResult
}

/** SQLite-backed raw event log; dedup is the UNIQUE(team, channel, event) key. */
export class SqliteRawEventStore implements RawEventStore {
  constructor(private readonly db: Db) {}

  persist(event: SlackMessageEvent | SlackMessageChange): PersistResult {
    const result = this.db
      .prepare(
        `INSERT OR IGNORE INTO raw_events (team_id, channel_id, event_id, payload)
         VALUES (?, ?, ?, ?)`,
      )
      .run(event.teamId, event.channelId, event.eventId, JSON.stringify(event))
    return { isNew: result.changes === 1 }
  }
}
