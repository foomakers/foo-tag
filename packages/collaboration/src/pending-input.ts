import type { Db } from '@learnn/shared'

/**
 * Per-job FIFO of thread inputs posted while a run was active. Collaboration
 * owns the queue; Session reads and clears it only through this contract.
 */
export interface PendingInputs {
  append(jobId: string, text: string): void
  /** The job's pending inputs, oldest first (read-only). */
  listPending(jobId: string): string[]
  /** Count thread and legacy session rows without moving or consuming them. */
  countPending(jobId: string, previousId?: string): number
  clearPending(jobId: string): void
  /** List then clear in one transaction: nothing is lost or consumed twice. */
  takePending(jobId: string): string[]
  /** Snapshot for remote delivery. Remove each row only after the provider accepts it. */
  forDelivery(
    jobId: string,
    previousId?: string,
  ): { id: number; text: string; acknowledge(): void }[]
}

/** Durable SQLite-backed {@link PendingInputs}; order is the autoincrement `seq`. */
export class SqlitePendingInputs implements PendingInputs {
  constructor(private readonly db: Db) {}

  append(jobId: string, text: string): void {
    this.db.prepare('INSERT INTO pending_inputs (job_id, text) VALUES (?, ?)').run(jobId, text)
  }

  listPending(jobId: string): string[] {
    const rows = this.db
      .prepare('SELECT text FROM pending_inputs WHERE job_id = ? ORDER BY seq')
      .all(jobId) as { text: string }[]
    return rows.map(r => r.text)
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

  takePending(jobId: string): string[] {
    return this.db.transaction(() => {
      const texts = this.listPending(jobId)
      this.clearPending(jobId)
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
    const rows = this.db
      .prepare('SELECT seq, text FROM pending_inputs WHERE job_id = ? ORDER BY seq')
      .all(jobId) as { seq: number; text: string }[]
    const remove = this.db.prepare('DELETE FROM pending_inputs WHERE job_id = ? AND seq = ?')
    return rows.map(({ seq, text }) => ({
      id: seq,
      text,
      acknowledge: () => {
        remove.run(jobId, seq)
      },
    }))
  }
}
