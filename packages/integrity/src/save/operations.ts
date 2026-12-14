import type { Db } from '@learnn/shared'

/** Terminal status of a recorded operation. */
export type OperationStatus = 'started' | 'verified' | 'failed'

/** An `operations` audit row — written before any external claim of "done". */
export interface OperationRow {
  readonly runId: string
  readonly type: string
  readonly status: OperationStatus
  readonly detail?: string
}

/** Append an `operations` row; returns its id. No silent loss (AC-4). */
export function recordOperation(db: Db, row: OperationRow): number {
  const result = db
    .prepare(`INSERT INTO operations (run_id, type, status, detail) VALUES (?, ?, ?, ?)`)
    .run(row.runId, row.type, row.status, row.detail ?? null)
  return Number(result.lastInsertRowid)
}

/** Settle a row recorded `started` before its external write. */
export function settleOperation(db: Db, id: number, status: 'verified' | 'failed'): void {
  db.prepare(`UPDATE operations SET status = ? WHERE id = ?`).run(status, id)
}
