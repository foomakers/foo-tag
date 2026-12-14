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

/**
 * Start an operation: with `detail`, a `started` row exists now and is settled in place later;
 * without it, one row is recorded at settlement. Returns the settle function.
 */
export function beginOperation(
  db: Db,
  meta: { runId: string; type: string; detail?: string },
): (status: 'verified' | 'failed') => void {
  const { runId, type, detail } = meta
  if (detail === undefined) return status => void recordOperation(db, { runId, type, status })
  const id = recordOperation(db, { runId, type, status: 'started', detail })
  return status => void db.prepare(`UPDATE operations SET status = ? WHERE id = ?`).run(status, id)
}
