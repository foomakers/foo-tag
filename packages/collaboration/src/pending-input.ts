import type { Db } from '@learnn/shared'
import {
  newerEdit,
  toCandidate,
  type ConversationKey,
  type InputCandidate,
  type MessageKey,
  type Row,
} from './input.js'

type Origin =
  | { inputId: number }
  | {
      channelId: string
      messageTs: string
      teamId?: string
      threadTs?: string
      userId?: string
    }

/**
 * Per-job FIFO of thread inputs posted while a run was active. Collaboration
 * owns the queue; Session reads and clears it only through this contract.
 */
export interface PendingInputs {
  /** Registered inputs reference their live row. Standalone inputs keep their text here. */
  append(jobId: string, text: string, origin?: Origin): void
  /** Take one registered input, including replies left behind by a previous job. */
  takeNext(conversation: ConversationKey): InputCandidate | undefined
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
  clearPending(jobId: string): void
  /** Deliver and clear in one transaction, marking registered inputs consumed. */
  takePending(jobId: string): string[]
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
  constructor(private readonly db: Db) {}

  append(jobId: string, text: string, origin?: Origin): void {
    if (origin && 'inputId' in origin) {
      this.db
        .prepare("INSERT INTO pending_inputs (job_id, text, input_id) VALUES (?, '', ?)")
        .run(jobId, origin.inputId)
      return
    }
    const { channelId, messageTs, teamId, threadTs, userId } = origin ?? {}
    this.db
      .prepare(
        `INSERT INTO pending_inputs (job_id, text, channel_id, message_ts, team_id, thread_ts, author_id)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        jobId,
        text,
        channelId ?? null,
        messageTs ?? null,
        teamId ?? null,
        threadTs ?? null,
        userId ?? null,
      )
  }

  takeNext(conversation: ConversationKey): InputCandidate | undefined {
    return this.db.transaction(() => {
      const row = this.db
        .prepare(
          `SELECT p.seq, i.* FROM pending_inputs p JOIN inputs i ON i.id = p.input_id
           WHERE i.team_id = ? AND i.channel_id = ? AND i.thread_ts = ?
             AND i.state = 'pending' AND i.revoked_at IS NULL AND i.consumed_at IS NULL
           ORDER BY p.seq LIMIT 1`,
        )
        .get(conversation.teamId, conversation.channelId, conversation.threadTs) as
        | (Row & { seq: number })
        | undefined
      if (!row) return undefined
      this.db.prepare('DELETE FROM pending_inputs WHERE seq = ?').run(row.seq)
      return toCandidate(row)
    })()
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
          'UPDATE pending_inputs SET prior_text = text, text = ?, edited_ts = ? WHERE seq = ?',
        )
        .run(text, editedTs ?? null, row.seq)
      return 'replaced'
    })()
  }

  remove(channelId: string, messageTs: string, change?: MessageKey): 'removed' | 'unknown' {
    const r = this.db
      .prepare(`DELETE FROM pending_inputs WHERE ${STANDALONE_MESSAGE}`)
      .run(messageKey(channelId, messageTs, change))
    return r.changes > 0 ? 'removed' : 'unknown'
  }

  listPending(jobId: string): string[] {
    const rows = this.db
      .prepare(
        `SELECT COALESCE(i.text, p.text) AS text FROM pending_inputs p
         LEFT JOIN inputs i ON i.id = p.input_id WHERE p.job_id = ?
         AND i.revoked_at IS NULL AND i.consumed_at IS NULL ORDER BY p.seq`,
      )
      .all(jobId) as { text: string }[]
    return rows.map(r => r.text)
  }

  clearPending(jobId: string): void {
    this.db.prepare('DELETE FROM pending_inputs WHERE job_id = ?').run(jobId)
  }

  takePending(jobId: string): string[] {
    return this.db.transaction(() => {
      const rows = this.db
        .prepare<
          [string],
          { input_id: number | null; text: string }
        >('SELECT input_id, text FROM pending_inputs WHERE job_id = ? ORDER BY seq')
        .all(jobId)
      const texts = rows.flatMap(row => {
        if (row.input_id === null) return [row.text]
        const input = this.db
          .prepare<[number], { text: string }>(
            `UPDATE inputs SET state = 'consumed', consumed_at = datetime('now')
             WHERE id = ? AND state = 'pending' AND revoked_at IS NULL AND consumed_at IS NULL
             RETURNING text`,
          )
          .get(row.input_id)
        return input ? [input.text] : []
      })
      this.clearPending(jobId)
      return texts
    })()
  }
}
