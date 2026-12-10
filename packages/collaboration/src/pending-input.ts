import type { Db } from '@learnn/shared'

/**
 * Per-job FIFO of thread inputs posted while a run was active. Collaboration
 * owns the queue; Session reads and clears it only through this contract.
 */
export interface PendingInputs {
  /** `origin` (channel + Slack message ts) lets a later edit/delete find the input. */
  append(jobId: string, text: string, origin?: { channelId: string; messageTs: string }): void
  /** Replace a still-queued input's text in place (FIFO position kept). */
  edit(channelId: string, messageTs: string, text: string): 'replaced' | 'unknown'
  /** Drop a still-queued input. */
  remove(channelId: string, messageTs: string): 'removed' | 'unknown'
  /** The job's pending inputs, oldest first (read-only). */
  listPending(jobId: string): string[]
  clearPending(jobId: string): void
  /** List then clear in one transaction: nothing is lost or consumed twice. */
  takePending(jobId: string): string[]
}

/** Durable SQLite-backed {@link PendingInputs}; order is the autoincrement `seq`. */
export class SqlitePendingInputs implements PendingInputs {
  constructor(private readonly db: Db) {}

  append(jobId: string, text: string, origin?: { channelId: string; messageTs: string }): void {
    this.db
      .prepare(
        'INSERT INTO pending_inputs (job_id, text, channel_id, message_ts) VALUES (?, ?, ?, ?)',
      )
      .run(jobId, text, origin?.channelId ?? null, origin?.messageTs ?? null)
  }

  edit(channelId: string, messageTs: string, text: string): 'replaced' | 'unknown' {
    const r = this.db
      .prepare('UPDATE pending_inputs SET text = ? WHERE channel_id = ? AND message_ts = ?')
      .run(text, channelId, messageTs)
    return r.changes > 0 ? 'replaced' : 'unknown'
  }

  remove(channelId: string, messageTs: string): 'removed' | 'unknown' {
    const r = this.db
      .prepare('DELETE FROM pending_inputs WHERE channel_id = ? AND message_ts = ?')
      .run(channelId, messageTs)
    return r.changes > 0 ? 'removed' : 'unknown'
  }

  listPending(jobId: string): string[] {
    const rows = this.db
      .prepare('SELECT text FROM pending_inputs WHERE job_id = ? ORDER BY seq')
      .all(jobId) as { text: string }[]
    return rows.map(r => r.text)
  }

  clearPending(jobId: string): void {
    this.db.prepare('DELETE FROM pending_inputs WHERE job_id = ?').run(jobId)
  }

  takePending(jobId: string): string[] {
    return this.db.transaction(() => {
      const texts = this.listPending(jobId)
      this.clearPending(jobId)
      return texts
    })()
  }
}
