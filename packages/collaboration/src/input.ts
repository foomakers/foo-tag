import type { Db } from '@learnn/shared'

/** The fields of a delivered mention that become a registered input. */
export interface InputCandidate {
  teamId: string
  channelId: string
  eventId: string
  threadTs: string
  text: string
  /** Slack user id of the author (authorization is #21). */
  authorId?: string
  /** Slack event ts: send order within the conversation. */
  eventTs?: string
}

/** Identifies one registered input. */
export type InputKey = Pick<InputCandidate, 'teamId' | 'channelId' | 'eventId'>

/** Identifies one conversation (team, channel, root ts). */
export type ConversationKey = Pick<InputCandidate, 'teamId' | 'channelId' | 'threadTs'>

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
  /** When set, only inputs registered before this event (same team/channel) are returned; later-registered ones are excluded whatever their ts. */
  beforeEventId?: string
}

/** Identifies a registered input by its Slack message ts (what edit/delete events carry). */
export interface MessageKey {
  teamId: string
  channelId: string
  messageTs: string
}

/** `acted-on`: a run already took the input (immutable). `unknown`: not a (live) registered input. */
export type EditOutcome = 'replaced' | 'acted-on' | 'unknown'
export type RemoveOutcome = 'removed' | 'revoked' | 'unknown'

/** Registers mention inputs, collapsing Slack retries via the idempotency key. */
export interface InputStore {
  /** Pending → replace text, keeping the prior text; any later state is left untouched. */
  edit(key: MessageKey, text: string): EditOutcome
  /** Pending → delete; leased/consumed/completed → mark revoked (row kept). */
  remove(key: MessageKey): RemoveOutcome
  register(input: InputCandidate): RegisterResult
  /** A conversation's registered inputs in send order (event ts, then event_id), bounded to the most recent `limit`. */
  readConversation(query: ConversationQuery): InputCandidate[]
  /** Unprocessed inputs registered for one thread (read-only). */
  pendingCount(channelId: string, threadTs: string): number
  /** Mark an input processed once its reply was posted. */
  markProcessed(input: InputKey): void
  /** pending → leased; false when another run already leased it (or it is past pending). */
  lease(input: InputKey): boolean
  /** leased → consumed. */
  consume(input: InputKey): boolean
  /** consumed → completed. */
  complete(input: InputKey): boolean
  /** Atomically lease a conversation's pending inputs, oldest→newest by event ts; returns the ones won. */
  leaseConversation(conv: ConversationKey): InputCandidate[]
  /** Recovery: inputs leased but never consumed become pending again; returns how many. */
  recoverLeased(): number
}

type Row = {
  team_id: string
  channel_id: string
  event_id: string
  thread_ts: string
  text: string
  author_id: string | null
  event_ts: string
}

const COLS = 'team_id, channel_id, event_id, thread_ts, text, author_id, event_ts'

const toCandidate = (r: Row): InputCandidate => ({
  teamId: r.team_id,
  channelId: r.channel_id,
  eventId: r.event_id,
  threadTs: r.thread_ts,
  text: r.text,
  ...(r.author_id === null ? {} : { authorId: r.author_id }),
  ...(r.event_ts === '' ? {} : { eventTs: r.event_ts }),
})

/** Registers mention inputs, collapsing Slack retries via the idempotency key. */
export class SqliteInputStore implements InputStore {
  constructor(private readonly db: Db) {
    const cols = db.prepare('PRAGMA table_info(inputs)').all() as { name: string }[]
    if (!cols.some(c => c.name === 'processed')) {
      db.exec('ALTER TABLE inputs ADD COLUMN processed INTEGER NOT NULL DEFAULT 0')
      // rows predating the column were handled by the previous release
      db.exec('UPDATE inputs SET processed = 1')
    }
    for (const ddl of [
      'author_id TEXT',
      "event_ts TEXT NOT NULL DEFAULT ''",
      "state TEXT NOT NULL DEFAULT 'pending'",
      'prior_text TEXT',
      'revoked_at TEXT',
    ]) {
      const name = ddl.split(' ')[0]
      if (!cols.some(c => c.name === name)) {
        db.exec(`ALTER TABLE inputs ADD COLUMN ${ddl}`)
        if (name === 'state') db.exec("UPDATE inputs SET state = 'completed' WHERE processed = 1")
      }
    }
  }

  private find(key: MessageKey): { id: number; state: string } | undefined {
    if (key.messageTs === '') return undefined
    return this.db
      .prepare(
        'SELECT id, state FROM inputs WHERE team_id = ? AND channel_id = ? AND event_ts = ? AND revoked_at IS NULL',
      )
      .get(key.teamId, key.channelId, key.messageTs) as { id: number; state: string } | undefined
  }

  edit(key: MessageKey, text: string): EditOutcome {
    return this.db.transaction((): EditOutcome => {
      const row = this.find(key)
      if (row === undefined) return 'unknown'
      if (row.state !== 'pending') return 'acted-on'
      this.db
        .prepare('UPDATE inputs SET prior_text = text, text = ? WHERE id = ?')
        .run(text, row.id)
      return 'replaced'
    })()
  }

  remove(key: MessageKey): RemoveOutcome {
    return this.db.transaction((): RemoveOutcome => {
      const row = this.find(key)
      if (row === undefined) return 'unknown'
      if (row.state === 'pending') {
        this.db.prepare('DELETE FROM inputs WHERE id = ?').run(row.id)
        return 'removed'
      }
      this.db.prepare("UPDATE inputs SET revoked_at = datetime('now') WHERE id = ?").run(row.id)
      return 'revoked'
    })()
  }

  markProcessed(input: InputKey): void {
    this.db
      .prepare(
        "UPDATE inputs SET processed = 1, state = 'completed' WHERE team_id = ? AND channel_id = ? AND event_id = ?",
      )
      .run(input.teamId, input.channelId, input.eventId)
  }

  private move(input: InputKey, from: string, to: string): boolean {
    const extra = to === 'completed' ? ', processed = 1' : ''
    return (
      this.db
        .prepare(
          `UPDATE inputs SET state = ?${extra} WHERE team_id = ? AND channel_id = ? AND event_id = ? AND state = ?`,
        )
        .run(to, input.teamId, input.channelId, input.eventId, from).changes === 1
    )
  }

  lease(input: InputKey): boolean {
    return this.move(input, 'pending', 'leased')
  }

  consume(input: InputKey): boolean {
    return this.move(input, 'leased', 'consumed')
  }

  complete(input: InputKey): boolean {
    return this.move(input, 'consumed', 'completed')
  }

  leaseConversation(conv: ConversationKey): InputCandidate[] {
    return this.db.transaction(() =>
      (
        this.db
          .prepare(
            `SELECT ${COLS} FROM inputs WHERE team_id = ? AND channel_id = ? AND thread_ts = ? AND state = 'pending'
             ORDER BY event_ts, event_id`,
          )
          .all(conv.teamId, conv.channelId, conv.threadTs) as Row[]
      )
        .map(toCandidate)
        .filter(c => this.lease(c)),
    )()
  }

  recoverLeased(): number {
    return this.db.prepare("UPDATE inputs SET state = 'pending' WHERE state = 'leased'").run()
      .changes
  }

  pendingCount(channelId: string, threadTs: string): number {
    const row = this.db
      .prepare(
        'SELECT COUNT(*) AS n FROM inputs WHERE channel_id = ? AND thread_ts = ? AND processed = 0',
      )
      .get(channelId, threadTs) as { n: number }
    return row.n
  }

  register(input: InputCandidate): RegisterResult {
    const result = this.db
      .prepare(
        `INSERT OR IGNORE INTO inputs (team_id, channel_id, event_id, thread_ts, text, author_id, event_ts)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        input.teamId,
        input.channelId,
        input.eventId,
        input.threadTs,
        input.text,
        input.authorId ?? null,
        input.eventTs ?? '',
      )
    return { isNew: result.changes === 1 }
  }

  readConversation(q: ConversationQuery): InputCandidate[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM (
           SELECT ${COLS} FROM inputs
           WHERE team_id = ? AND channel_id = ? AND thread_ts = ?
             AND (? IS NULL OR id < COALESCE(
               (SELECT id FROM inputs WHERE team_id = ? AND channel_id = ? AND event_id = ?), 9223372036854775807))
           ORDER BY event_ts DESC, event_id DESC LIMIT ?)
         ORDER BY event_ts, event_id`,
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
      ) as Row[]
    return rows.map(toCandidate)
  }

  count(): number {
    return (this.db.prepare('SELECT COUNT(*) AS n FROM inputs').get() as { n: number }).n
  }
}
