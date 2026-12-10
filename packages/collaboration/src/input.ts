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

/** Identifies one conversation (thread) and bounds how many inputs a read returns. */
export interface ConversationQuery {
  teamId: string
  channelId: string
  threadTs: string
  /** Max inputs returned (the most recent ones). */
  limit: number
  /** When set, only inputs registered before this event (same team/channel) are returned. */
  beforeEventId?: string
}

/** Registers mention inputs, collapsing Slack retries via the idempotency key. */
export interface InputStore {
  register(input: InputCandidate): RegisterResult
  /** A conversation's registered inputs, oldest→newest, bounded to the most recent `limit`. */
  readConversation(query: ConversationQuery): InputCandidate[]
}

/** Registers mention inputs, collapsing Slack retries via the idempotency key. */
export class SqliteInputStore implements InputStore {
  constructor(private readonly db: Db) {}

  register(input: InputCandidate): RegisterResult {
    const result = this.db
      .prepare(
        `INSERT OR IGNORE INTO inputs (team_id, channel_id, event_id, thread_ts, text)
         VALUES (?, ?, ?, ?, ?)`,
      )
      .run(input.teamId, input.channelId, input.eventId, input.threadTs, input.text)
    return { isNew: result.changes === 1 }
  }

  readConversation(q: ConversationQuery): InputCandidate[] {
    const rows = this.db
      .prepare(
        `SELECT team_id, channel_id, event_id, thread_ts, text FROM inputs
         WHERE team_id = ? AND channel_id = ? AND thread_ts = ?
           AND (? IS NULL OR id < COALESCE(
             (SELECT id FROM inputs WHERE team_id = ? AND channel_id = ? AND event_id = ?), 9223372036854775807))
         ORDER BY id DESC LIMIT ?`,
      )
      .all(
        q.teamId,
        q.channelId,
        q.threadTs,
        q.beforeEventId ?? null,
        q.teamId,
        q.channelId,
        q.beforeEventId ?? null,
        Math.max(0, q.limit),
      ) as {
      team_id: string
      channel_id: string
      event_id: string
      thread_ts: string
      text: string
    }[]
    return rows.reverse().map(r => ({
      teamId: r.team_id,
      channelId: r.channel_id,
      eventId: r.event_id,
      threadTs: r.thread_ts,
      text: r.text,
    }))
  }

  count(): number {
    return (this.db.prepare('SELECT COUNT(*) AS n FROM inputs').get() as { n: number }).n
  }
}
