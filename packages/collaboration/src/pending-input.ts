import type { Db } from '@learnn/shared'

/**
 * Per-job FIFO of thread inputs posted while a run was active. Collaboration
 * owns the queue; Session reads and clears it only through this contract.
 */
export interface PendingInputs {
  append(jobId: string, text: string): void
  /** The job's pending inputs, oldest first (read-only). */
  listPending(jobId: string): string[]
  clearPending(jobId: string): void
  /** List then clear in one transaction: nothing is lost or consumed twice. */
  takePending(jobId: string): string[]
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
