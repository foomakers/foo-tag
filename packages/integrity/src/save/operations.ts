import type { Db } from '@learnn/shared'

/** Status of a recorded operation. `started` = in flight (settled in place later); `uncertain` = sent without a confirmed result: possibly written. */
export type OperationStatus = 'started' | 'verified' | 'failed' | 'uncertain'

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

/** Write state of a run, as recovery needs it. `uncertain` counts as possibly-written. */
export interface RunOperations {
  readonly rows: readonly OperationRow[]
  readonly hasExternalWrite: boolean
  readonly uncertain: boolean
}

/**
 * Operations of a run (one indexed query on `run_id`). A claimed key still `started`
 * (crash mid-write) is surfaced as an `uncertain` row, since the write may have landed.
 */
export function operationsForRun(db: Db, runId: string): RunOperations {
  const recorded = db
    .prepare(`SELECT run_id, type, status, detail FROM operations WHERE run_id = ? ORDER BY id`)
    .all(runId) as {
    run_id: string
    type: string
    status: OperationStatus
    detail: string | null
  }[]
  const started = db
    .prepare(`SELECT key FROM operation_keys WHERE run_id = ? AND status = 'started' ORDER BY key`)
    .all(runId) as { key: string }[]
  const rows: OperationRow[] = [
    ...recorded
      .filter(row => row.status !== 'failed')
      .map(row => ({
        runId: row.run_id,
        type: row.type,
        status: row.status,
        ...(row.detail === null ? {} : { detail: row.detail }),
      })),
    ...started.map(row => ({
      runId,
      type: 'unconfirmed',
      status: 'uncertain' as const,
      detail: row.key,
    })),
  ]
  return {
    rows,
    hasExternalWrite: rows.length > 0,
    uncertain: rows.some(row => row.status === 'uncertain'),
  }
}
