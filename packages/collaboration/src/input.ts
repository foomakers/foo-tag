import { type Db } from '@learnn/storage-sqlite'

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
  /** Slack message ts: the target of an edit or deletion. */
  messageTs?: string
  /** The attachment notice is still due, even if another event resumes delivery. */
  attachmentNoticePending?: boolean
}

/** Identifies one registered input. */
export type InputKey = Pick<InputCandidate, 'teamId' | 'channelId' | 'eventId'>

/** Identifies one conversation (team, channel, root ts). */
export type ConversationKey = Pick<InputCandidate, 'teamId' | 'channelId' | 'threadTs'>

/** Only a newly registered input may be queued. */
export type RegisterResult = { isNew: true; inputId: number } | { isNew: false }

/** Identifies one conversation (thread) and bounds how many inputs a read returns. */
export interface ConversationQuery {
  teamId: string
  channelId: string
  threadTs: string
  /** Max inputs returned (the most recent ones). */
  limit: number
  /** When set, only inputs registered before this event (same team/channel) are returned; later-registered ones are excluded whatever their ts. */
  beforeEventId?: string
  /** Exclude withdrawn text from prompts. Audit reads retain it by default. */
  excludeRevoked?: boolean
  /** Only include inputs already dispatched, including completed legacy rows. */
  deliveredOnly?: boolean
}

/** Identifies a registered input by its Slack message ts (what edit/delete events carry). */
export interface MessageKey {
  teamId: string
  channelId: string
  messageTs: string
  /** Some Slack deletions omit the root. */
  threadTs?: string
  userId?: string
  editedTs?: string
  /** Bot identity for classifying a queued edit at dispatch. */
  botUserId?: string
}

/** Compare Slack seconds and fractional digits separately, preserving all precision. */
export function newerEdit(previous: string | null, incoming?: string): boolean {
  if (incoming === undefined) return previous === null
  if (!/^\d+(?:\.\d+)?$/.test(incoming)) return false
  if (previous === null) return true
  const [a = '0', fraction = ''] = incoming.split('.')
  const [b = '0', prior = ''] = previous.split('.')
  if (BigInt(a) !== BigInt(b)) return BigInt(a) > BigInt(b)
  return fraction.padEnd(prior.length, '0') > prior.padEnd(fraction.length, '0')
}

/** `acted-on`: a run already took the input (immutable). `unknown`: not a (live) registered input. */
export type EditOutcome = 'replaced' | 'acted-on' | 'unknown'
export type RemoveOutcome = 'removed' | 'revoked' | 'unknown'

/** Registers mention inputs, collapsing Slack retries via the idempotency key. */
export interface InputStore {
  /** Pending or leased → replace text and keep the prior text until delivery. */
  edit(key: MessageKey, text: string): EditOutcome
  /** Pending or leased → delete. Consumed or completed → revoke and keep for audit. */
  remove(key: MessageKey): RemoveOutcome
  register(input: InputCandidate): RegisterResult
  /** Claim the notice once across immediate and queued delivery. */
  takeAttachmentNotice(input: InputKey): boolean
  restoreAttachmentNotice(input: InputKey): void
  findByMessageTs(key: MessageKey): InputCandidate | undefined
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
  /** Claim and return the latest text in one statement, or undefined if withdrawn. */
  consumeText(input: InputKey): string | undefined
  /** consumed → completed. */
  complete(input: InputKey): boolean
  /** Atomically lease a conversation's pending inputs, oldest→newest by event ts; returns the ones won. */
  leaseConversation(conv: ConversationKey): InputCandidate[]
  /** Recovery: inputs leased but never consumed become pending again; returns how many. */
  recoverLeased(): number
}

export type Row = {
  team_id: string
  channel_id: string
  event_id: string
  thread_ts: string
  text: string
  author_id: string | null
  event_ts: string
  message_ts: string | null
  attachment_notice_pending: number
}

const COLS =
  'team_id, channel_id, event_id, thread_ts, text, author_id, event_ts, message_ts, attachment_notice_pending'

export const toCandidate = (r: Row): InputCandidate => ({
  teamId: r.team_id,
  channelId: r.channel_id,
  eventId: r.event_id,
  threadTs: r.thread_ts,
  text: r.text,
  ...(r.author_id === null ? {} : { authorId: r.author_id }),
  ...(r.event_ts === '' ? {} : { eventTs: r.event_ts }),
  ...(r.message_ts === null ? {} : { messageTs: r.message_ts }),
  ...(r.attachment_notice_pending && { attachmentNoticePending: true }),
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
      'message_ts TEXT',
      'attachment_notice_pending INTEGER NOT NULL DEFAULT 0',
      "state TEXT NOT NULL DEFAULT 'pending'",
      'prior_text TEXT',
      'edited_ts TEXT',
      'consumed_at TEXT',
      'revoked_at TEXT',
    ]) {
      const name = ddl.split(' ')[0]
      if (!cols.some(c => c.name === name)) {
        db.exec(`ALTER TABLE inputs ADD COLUMN ${ddl}`)
        if (name === 'state') db.exec("UPDATE inputs SET state = 'completed' WHERE processed = 1")
      }
    }
    // Older releases stored the Slack message ts in event_ts alone.
    db.exec("UPDATE inputs SET message_ts = event_ts WHERE message_ts IS NULL AND event_ts != ''")
  }

  private find(key: MessageKey) {
    if (key.messageTs === '') return undefined
    const thread = key.threadTs === undefined ? [] : [key.threadTs]
    return this.db
      .prepare(
        `SELECT id, state, consumed_at, edited_ts, ${COLS} FROM inputs
         WHERE team_id = ? AND channel_id = ? AND message_ts = ? AND revoked_at IS NULL
         ${thread.length ? 'AND thread_ts = ?' : ''} LIMIT 1`,
      )
      .get(key.teamId, key.channelId, key.messageTs, ...thread) as
      | (Row & { id: number; state: string; consumed_at: string | null; edited_ts: string | null })
      | undefined
  }

  findByMessageTs(key: MessageKey): InputCandidate | undefined {
    const row = this.find(key)
    return row && toCandidate(row)
  }

  private findForChange(key: MessageKey) {
    const row = this.find(key)
    if (!row || (row.author_id && row.author_id !== key.userId)) return undefined
    const delivered =
      row.consumed_at !== null || (row.state !== 'pending' && row.state !== 'leased')
    return { id: row.id, editedTs: row.edited_ts, delivered }
  }

  edit(key: MessageKey, text: string): EditOutcome {
    return this.db.transaction((): EditOutcome => {
      const row = this.findForChange(key)
      if (!row) return 'unknown'
      if (row.delivered) return 'acted-on'
      if (!newerEdit(row.editedTs, key.editedTs)) return 'unknown'
      this.db
        .prepare('UPDATE inputs SET prior_text = text, text = ?, edited_ts = ? WHERE id = ?')
        .run(text, key.editedTs ?? null, row.id)
      if (key.botUserId) {
        this.db
          .prepare('UPDATE pending_inputs SET bot_user_id = ? WHERE input_id = ?')
          .run(key.botUserId, row.id)
      }
      return 'replaced'
    })()
  }

  remove(key: MessageKey): RemoveOutcome {
    return this.db.transaction((): RemoveOutcome => {
      const row = this.findForChange(key)
      if (row === undefined) return 'unknown'
      if (!row.delivered) {
        this.db.prepare('DELETE FROM inputs WHERE id = ?').run(row.id)
        return 'removed'
      }
      this.db.prepare("UPDATE inputs SET revoked_at = datetime('now') WHERE id = ?").run(row.id)
      return 'revoked'
    })()
  }

  /** Whether this author already addressed the bot in this thread. */
  hasAddressed(key: {
    teamId: string
    channelId: string
    threadTs: string
    authorId: string
  }): boolean {
    return (
      this.db
        .prepare(
          `SELECT 1 FROM inputs WHERE team_id = ? AND channel_id = ? AND thread_ts = ?
           AND author_id = ? AND revoked_at IS NULL LIMIT 1`,
        )
        .get(key.teamId, key.channelId, key.threadTs, key.authorId) !== undefined
    )
  }

  markProcessed(input: InputKey): void {
    this.db
      .prepare(
        "UPDATE inputs SET processed = 1, state = 'completed' WHERE team_id = ? AND channel_id = ? AND event_id = ?",
      )
      .run(input.teamId, input.channelId, input.eventId)
  }

  private move(input: InputKey, from: string, update: string) {
    const live = from === 'consumed' ? '' : 'AND revoked_at IS NULL AND consumed_at IS NULL'
    return this.db
      .prepare<[string, string, string, string], { id: number; text: string }>(
        `UPDATE inputs SET ${update}
         WHERE team_id = ? AND channel_id = ? AND event_id = ? AND state = ? ${live}
         RETURNING id, text`,
      )
      .get(input.teamId, input.channelId, input.eventId, from)
  }

  lease(input: InputKey): boolean {
    return this.move(input, 'pending', "state = 'leased'") !== undefined
  }

  consume(input: InputKey): boolean {
    return this.consumeText(input) !== undefined
  }

  consumeText(input: InputKey): string | undefined {
    return this.db.transaction(() => {
      const row = this.move(input, 'leased', "state = 'consumed', consumed_at = datetime('now')")
      if (row) this.db.prepare('DELETE FROM pending_inputs WHERE input_id = ?').run(row.id)
      return row?.text
    })()
  }

  complete(input: InputKey): boolean {
    return this.move(input, 'consumed', "state = 'completed', processed = 1") !== undefined
  }

  leaseConversation(conv: ConversationKey): InputCandidate[] {
    return this.db.transaction(() =>
      (
        this.db
          .prepare(
            `SELECT ${COLS} FROM inputs WHERE team_id = ? AND channel_id = ? AND thread_ts = ?
             AND state = 'pending' AND revoked_at IS NULL AND consumed_at IS NULL
             ORDER BY event_ts, event_id`,
          )
          .all(conv.teamId, conv.channelId, conv.threadTs) as Row[]
      )
        .map(toCandidate)
        .filter(c => this.lease(c)),
    )()
  }

  recoverLeased(): number {
    return this.db
      .prepare(
        `UPDATE inputs SET state = 'pending'
         WHERE state = 'leased' AND revoked_at IS NULL AND consumed_at IS NULL`,
      )
      .run().changes
  }

  pendingCount(channelId: string, threadTs: string): number {
    const row = this.db
      .prepare(
        `SELECT COUNT(*) AS n FROM inputs
         WHERE channel_id = ? AND thread_ts = ? AND processed = 0 AND revoked_at IS NULL`,
      )
      .get(channelId, threadTs) as { n: number }
    return row.n
  }

  register(input: InputCandidate): RegisterResult {
    const result = this.db
      .prepare(`INSERT OR IGNORE INTO inputs (${COLS}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(
        input.teamId,
        input.channelId,
        input.eventId,
        input.threadTs,
        input.text,
        input.authorId ?? null,
        input.eventTs ?? '',
        input.messageTs ?? input.eventTs ?? null,
        Number(input.attachmentNoticePending ?? false),
      )
    return result.changes === 1
      ? { isNew: true, inputId: Number(result.lastInsertRowid) }
      : { isNew: false }
  }

  takeAttachmentNotice(input: InputKey): boolean {
    const result = this.db
      .prepare(
        `UPDATE inputs SET attachment_notice_pending = 0
         WHERE team_id = ? AND channel_id = ? AND event_id = ? AND attachment_notice_pending = 1`,
      )
      .run(input.teamId, input.channelId, input.eventId)
    return result.changes === 1
  }

  restoreAttachmentNotice(input: InputKey): void {
    this.db
      .prepare(
        `UPDATE inputs SET attachment_notice_pending = 1
         WHERE team_id = ? AND channel_id = ? AND event_id = ?`,
      )
      .run(input.teamId, input.channelId, input.eventId)
  }

  readConversation(q: ConversationQuery): InputCandidate[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM (
           SELECT ${COLS} FROM inputs
           WHERE team_id = ? AND channel_id = ? AND thread_ts = ?
             ${q.excludeRevoked ? 'AND revoked_at IS NULL' : ''}
             ${q.deliveredOnly ? "AND state IN ('consumed', 'completed')" : ''}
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
