import { QUEUED_PARTICIPANTS_SCHEMA } from './participants.js'
import {
  newerEdit,
  toCandidate,
  type ConversationKey,
  type InputCandidate,
  type InputKey,
  type MessageKey,
  type Row,
} from './input.js'
import { type Db } from '@learnn/storage-sqlite'

type PrepareInput = (text: string, botUserId?: string) => string | undefined

type PendingRow = {
  id: number | null
  state?: string | null
  text: string | null
  standalone: string
  bot_user_id: string | null
}

type MessageOrigin = Partial<{
  channelId: string
  messageTs: string
  teamId: string
  threadTs: string
  userId: string
}>

type Origin = { inputId: number } | (MessageOrigin & { channelId: string; messageTs: string })

/**
 * Per-job FIFO of thread inputs posted while a run was active. Collaboration
 * owns the queue; Session reads and clears it only through this contract.
 */
export interface PendingInputs {
  /** Registered inputs reference their live row. Standalone inputs keep their text here. */
  append(jobId: string, text: string, origin?: Origin, botUserId?: string): void
  /** Lease the oldest registered input, retaining its queue position until consumption. */
  takeNext(conversation: ConversationKey): InputCandidate | undefined
  /** Return an undispatched lease to its original position for the next run. */
  release(input: InputKey): boolean
  /** Replace a still-queued input's text in place (FIFO position kept). */
  edit(
    channelId: string,
    messageTs: string,
    text: string,
    change?: MessageKey,
  ): 'replaced' | 'unknown'
  /** Drop a still-queued input. */
  remove(channelId: string, messageTs: string, change?: MessageKey): 'removed' | 'unknown'
  /** The job's pending inputs, oldest first (read-only). */
  listPending(jobId: string): string[]
  /** Count thread and legacy session rows without moving or consuming them. */
  countPending(jobId: string, previousId?: string): number
  clearPending(jobId: string): void
  /** Prepare the latest text at dispatch. Omit undefined results without marking them consumed. */
  takePending(jobId: string, prepare?: PrepareInput): string[]
  /**
   * Snapshot for remote delivery. Call `begin` before the provider call, then `release` on a
   * confirmed rejection or `accept` + `acknowledge` once it answers. A row whose attempt never
   * resolved is `inDoubt`: it may have been delivered, so it is never sent again.
   */
  forDelivery(jobId: string, previousId?: string): DeliveryRow[]
}

export interface DeliveryRow {
  id: number
  text: string
  /** An earlier attempt never resolved. Read fresh: a release or acceptance changes it. */
  inDoubt(): boolean
  begin(): void
  release(): void
  accept(): void
  acknowledge(): void
}

const STANDALONE_MESSAGE = `input_id IS NULL AND channel_id = @channelId AND message_ts = @messageTs
  AND (team_id IS NULL OR team_id = @teamId)
  AND (@threadTs IS NULL OR thread_ts IS NULL OR thread_ts = @threadTs)
  AND (@legacy OR author_id IS NULL OR author_id = @userId)`

function messageKey(channelId: string, messageTs: string, change?: MessageKey) {
  return {
    channelId,
    messageTs,
    teamId: change?.teamId ?? null,
    threadTs: change?.threadTs ?? null,
    userId: change?.userId ?? null,
    legacy: Number(change === undefined),
  }
}

/** Durable SQLite-backed {@link PendingInputs}; order is the autoincrement `seq`. */
export class SqlitePendingInputs implements PendingInputs {
  constructor(private readonly db: Db) {
    db.exec(QUEUED_PARTICIPANTS_SCHEMA)
  }

  append(jobId: string, text: string, origin?: Origin, botUserId?: string): void {
    const botId = botUserId ?? null
    if (origin && 'inputId' in origin) {
      this.db
        .prepare(
          "INSERT INTO pending_inputs (job_id, text, input_id, bot_user_id) VALUES (?, '', ?, ?)",
        )
        .run(jobId, origin.inputId, botId)
      return
    }
    this.appendMessage(jobId, text, origin ?? {}, botId)
    this.recordParticipant(origin ?? {})
  }

  private appendMessage(jobId: string, text: string, origin: MessageOrigin, botId: string | null) {
    this.db
      .prepare(
        `INSERT INTO pending_inputs (job_id, text, channel_id, message_ts, team_id, thread_ts, author_id, bot_user_id)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        jobId,
        text,
        origin.channelId ?? null,
        origin.messageTs ?? null,
        origin.teamId ?? null,
        origin.threadTs ?? null,
        origin.userId ?? null,
        botId,
      )
  }

  private recordParticipant({ teamId, channelId, threadTs, userId }: MessageOrigin) {
    if (!teamId || !channelId || !threadTs || !userId) return
    try {
      this.db
        .prepare(
          `INSERT OR IGNORE INTO queued_participants
          (team_id, channel_id, thread_ts, author_id) VALUES (?, ?, ?, ?)`,
        )
        .run(teamId, channelId, threadTs, userId)
    } catch {
      // Participant telemetry is optional. The queued input must survive its failure.
    }
  }

  takeNext(conversation: ConversationKey): InputCandidate | undefined {
    // Choose the head before checking its lease. A command in flight can still become text.
    const row = this.db
      .prepare<[string, string, string], Row>(
        `UPDATE inputs SET state = 'leased' WHERE state = 'pending' AND id = (
           SELECT i.id FROM pending_inputs p JOIN inputs i ON i.id = p.input_id
           WHERE i.team_id = ? AND i.channel_id = ? AND i.thread_ts = ?
             AND i.state IN ('pending', 'leased') AND i.revoked_at IS NULL AND i.consumed_at IS NULL
           ORDER BY p.seq LIMIT 1
         ) RETURNING *`,
      )
      .get(conversation.teamId, conversation.channelId, conversation.threadTs)
    return row && toCandidate(row)
  }

  release(input: InputKey): boolean {
    const result = this.db
      .prepare(
        `UPDATE inputs SET state = 'pending' WHERE team_id = ? AND channel_id = ? AND event_id = ?
         AND state = 'leased' AND revoked_at IS NULL AND consumed_at IS NULL`,
      )
      .run(input.teamId, input.channelId, input.eventId)
    return result.changes === 1
  }

  edit(
    channelId: string,
    messageTs: string,
    text: string,
    change?: MessageKey,
  ): 'replaced' | 'unknown' {
    const editedTs = change?.editedTs
    const key = messageKey(channelId, messageTs, change)
    // An unthreaded edit targets the root. A deletion can omit the root entirely.
    if (change) key.threadTs ??= messageTs
    return this.db.transaction((): 'replaced' | 'unknown' => {
      const row = this.db
        .prepare(`SELECT seq, edited_ts FROM pending_inputs WHERE ${STANDALONE_MESSAGE}`)
        .get(key) as { seq: number; edited_ts: string | null } | undefined
      if (!row || !newerEdit(row.edited_ts, editedTs)) return 'unknown'
      this.db
        .prepare(
          `UPDATE pending_inputs SET prior_text = text, text = ?, edited_ts = ?,
           bot_user_id = COALESCE(?, bot_user_id) WHERE seq = ?`,
        )
        .run(text, editedTs ?? null, change?.botUserId ?? null, row.seq)
      return 'replaced'
    })()
  }
  remove(channelId: string, messageTs: string, change?: MessageKey): 'removed' | 'unknown' {
    const r = this.db
      .prepare(`DELETE FROM pending_inputs WHERE ${STANDALONE_MESSAGE}`)
      .run(messageKey(channelId, messageTs, change))
    return r.changes > 0 ? 'removed' : 'unknown'
  }

  private pendingRows(jobId: string) {
    const rows = this.db
      .prepare<[string], PendingRow>(
        `SELECT i.*, p.text AS standalone, p.bot_user_id FROM pending_inputs p
         LEFT JOIN inputs i ON i.id = p.input_id WHERE p.job_id = ?
         AND i.revoked_at IS NULL AND i.consumed_at IS NULL ORDER BY p.seq`,
      )
      .all(jobId)
    return rows.filter(r => r.state !== 'leased')
  }

  listPending(jobId: string): string[] {
    return this.pendingRows(jobId).map(r => r.text ?? r.standalone)
  }

  countPending(jobId: string, previousId?: string): number {
    const row = this.db
      .prepare('SELECT COUNT(*) AS n FROM pending_inputs WHERE job_id IN (?, ?)')
      .get(jobId, previousId ?? jobId) as { n: number }
    return row.n
  }

  clearPending(jobId: string): void {
    this.db.prepare('DELETE FROM pending_inputs WHERE job_id = ?').run(jobId)
  }

  takePending(jobId: string, prepare: PrepareInput = text => text): string[] {
    return this.db.transaction(() => {
      const texts = this.pendingRows(jobId).flatMap(row => {
        const text = prepare(row.text ?? row.standalone, row.bot_user_id ?? undefined)
        if (text === undefined) {
          if (row.id !== null) {
            this.db.prepare("DELETE FROM inputs WHERE id = ? AND state = 'pending'").run(row.id)
          }
          return []
        }
        if (row.id === null) return [text]
        const result = this.db
          .prepare(
            `UPDATE inputs SET state = 'consumed', consumed_at = datetime('now')
             WHERE id = ? AND state = 'pending' AND revoked_at IS NULL AND consumed_at IS NULL`,
          )
          .run(row.id)
        return result.changes ? [text] : []
      })
      // An in-flight lease still needs its queue link if dispatch fails.
      this.db
        .prepare(
          `DELETE FROM pending_inputs WHERE job_id = ? AND NOT EXISTS (
             SELECT 1 FROM inputs WHERE id = pending_inputs.input_id
               AND consumed_at IS NULL AND revoked_at IS NULL
           )`,
        )
        .run(jobId)
      return texts
    })()
  }
  forDelivery(jobId: string, previousId?: string) {
    // Older runs used the provider session ID. Keep their place in the same FIFO.
    if (previousId && previousId !== jobId) {
      this.db
        .prepare('UPDATE pending_inputs SET job_id = ? WHERE job_id = ?')
        .run(jobId, previousId)
    }
    this.dropAccepted(jobId)
    const rows = this.db
      .prepare(
        `SELECT p.seq, p.text FROM pending_inputs p
         WHERE p.job_id = ? ORDER BY p.seq`,
      )
      .all(jobId) as { seq: number; text: string }[]
    const run = (sql: string, seq: number) => this.db.prepare(sql).run(seq)
    return rows.map(({ seq, text }) => ({
      id: seq,
      text,
      inDoubt: () => {
        const row = this.db.prepare('SELECT state FROM pending_deliveries WHERE seq = ?').get(seq)
        return (row as { state: string } | undefined)?.state === 'sending'
      },
      begin: () => {
        run("INSERT OR REPLACE INTO pending_deliveries (seq, state) VALUES (?, 'sending')", seq)
      },
      release: () => {
        run('DELETE FROM pending_deliveries WHERE seq = ?', seq)
      },
      accept: () => {
        run("UPDATE pending_deliveries SET state = 'accepted' WHERE seq = ?", seq)
      },
      acknowledge: () => {
        this.db.transaction(() => {
          run('DELETE FROM pending_inputs WHERE seq = ?', seq)
          run('DELETE FROM pending_deliveries WHERE seq = ?', seq)
        })()
      },
    }))
  }

  /** Rows the provider accepted whose deletion failed are done: never resend them. */
  private dropAccepted(jobId: string): void {
    this.db.transaction(() => {
      this.db
        .prepare(
          `DELETE FROM pending_inputs WHERE job_id = ? AND seq IN
           (SELECT seq FROM pending_deliveries WHERE state = 'accepted')`,
        )
        .run(jobId)
      this.db
        .prepare('DELETE FROM pending_deliveries WHERE seq NOT IN (SELECT seq FROM pending_inputs)')
        .run()
    })()
  }
}
