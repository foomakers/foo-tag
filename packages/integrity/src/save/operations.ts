import type { Db } from '@learnn/shared'

/** Terminal status of a recorded operation. */
export type OperationStatus = 'verified' | 'failed' | 'uncertain'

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

/** Settle a previously recorded operation (e.g. an `uncertain` save) to its outcome. */
export function resolveOperation(
  db: Db,
  id: number,
  status: Exclude<OperationStatus, 'uncertain'>,
  detail?: string,
): void {
  db.prepare(`UPDATE operations SET status = ?, detail = ? WHERE id = ?`).run(
    status,
    detail ?? null,
    id,
  )
}
