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
        .prepare(
          'DELETE FROM pending_deliveries WHERE seq NOT IN (SELECT seq FROM pending_inputs)',
        )
        .run()
    })()
  }
}
