import type { Db } from '@learnn/shared'

/** The fields of a delivered mention that become a registered input. */
export interface InputCandidate {
  teamId: string
  channelId: string
  eventId: string
  threadTs: string
  text: string
}

export interface RegisterResult {
  /** False when an input for the same (team, channel, event) already existed. */
  isNew: boolean
}

/** Registers mention inputs, collapsing Slack retries via the idempotency key. */
export interface InputStore {
  register(input: InputCandidate): RegisterResult
  /** Unprocessed inputs registered for one thread (read-only). */
  pendingCount(channelId: string, threadTs: string): number
  /** Mark an input processed once its reply was posted. */
  markProcessed(input: Pick<InputCandidate, 'teamId' | 'channelId' | 'eventId'>): void
}

/** Registers mention inputs, collapsing Slack retries via the idempotency key. */
export class SqliteInputStore implements InputStore {
  constructor(private readonly db: Db) {
    const cols = db.prepare('PRAGMA table_info(inputs)').all() as { name: string }[]
    if (!cols.some(c => c.name === 'processed')) {
      db.exec('ALTER TABLE inputs ADD COLUMN processed INTEGER NOT NULL DEFAULT 0')
      // rows predating the column were handled by the previous release
      db.exec('UPDATE inputs SET processed = 1')
    }
  }

  markProcessed(input: Pick<InputCandidate, 'teamId' | 'channelId' | 'eventId'>): void {
    this.db
      .prepare(
        'UPDATE inputs SET processed = 1 WHERE team_id = ? AND channel_id = ? AND event_id = ?',
      )
      .run(input.teamId, input.channelId, input.eventId)
  }

  register(input: InputCandidate): RegisterResult {
    const result = this.db
      .prepare(
        `INSERT OR IGNORE INTO inputs (team_id, channel_id, event_id, thread_ts, text)
         VALUES (?, ?, ?, ?, ?)`,
      )
      .run(input.teamId, input.channelId, input.eventId, input.threadTs, input.text)
    return { isNew: result.changes === 1 }
  }

  pendingCount(channelId: string, threadTs: string): number {
    const row = this.db
      .prepare(
        'SELECT COUNT(*) AS n FROM inputs WHERE channel_id = ? AND thread_ts = ? AND processed = 0',
      )
      .get(channelId, threadTs) as { n: number }
    return row.n
  }

  count(): number {
    return (this.db.prepare('SELECT COUNT(*) AS n FROM inputs').get() as { n: number }).n
  }
}
