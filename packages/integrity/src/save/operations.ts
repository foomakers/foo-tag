import { type Db } from '@learnn/storage-sqlite'

/** Lifecycle of an external write: `planned → in_flight → succeeded | uncertain | failed`. */
export type OperationState = 'planned' | 'in_flight' | 'succeeded' | 'uncertain' | 'failed'
export type SettledState = Extract<OperationState, 'succeeded' | 'uncertain' | 'failed'>

/** Stored in `operations.status`; legacy terminal audit rows use `verified`. */
export type OperationStatus = OperationState | 'verified' | 'started'

/** Legal moves. `succeeded` is terminal; `uncertain`/`failed` re-enter only via an explicit retry. */
const TRANSITIONS: Record<OperationState, readonly OperationState[]> = {
  planned: ['in_flight'],
  in_flight: ['succeeded', 'uncertain', 'failed'],
  uncertain: ['succeeded', 'failed', 'in_flight'],
  failed: ['in_flight'],
  succeeded: [],
}

/** A legacy terminal `operations` audit row. */
export interface OperationRow {
  readonly runId: string
  readonly type: string
  readonly status: 'verified' | 'failed' | 'uncertain' | 'started'
  readonly detail?: string
}

/** Append a terminal `operations` row; returns its id. No silent loss. */
export function recordOperation(db: Db, row: OperationRow): number {
  const result = db
    .prepare(`INSERT INTO operations (run_id, type, status, detail) VALUES (?, ?, ?, ?)`)
    .run(row.runId, row.type, row.status, row.detail ?? null)
  return Number(result.lastInsertRowid)
}

export interface PlannedOperation {
  readonly runId: string
  readonly type: string
  readonly input?: Record<string, unknown>
  readonly idempotencyKey?: string
}

/** Record an external write as `planned`, before the call. Returns its id. */
export function recordPlanned(db: Db, op: PlannedOperation): number {
  const result = db
    .prepare(
      `INSERT INTO operations (run_id, type, status, idempotency_key, input_json)
       VALUES (?, ?, 'planned', ?, ?)`,
    )
    .run(op.runId, op.type, op.idempotencyKey ?? null, JSON.stringify(op.input ?? {}))
  return Number(result.lastInsertRowid)
}

export interface Operation {
  readonly id: number
  readonly runId: string
  readonly type: string
  readonly state: OperationStatus
  readonly idempotencyKey: string | null
  readonly input: Record<string, unknown>
  readonly externalRef: string | null
  readonly detail: string | null
  /** ISO UTC time the row was recorded. */
  readonly plannedAt: string
}

interface RawOperation {
  id: number
  run_id: string
  type: string
  status: OperationStatus
  idempotency_key: string | null
  input_json: string | null
  external_ref: string | null
  detail: string | null
  created_at: string
}

export function getOperation(db: Db, id: number): Operation | undefined {
  const r = db.prepare(`SELECT * FROM operations WHERE id = ?`).get(id) as RawOperation | undefined
  return (
    r && {
      id: r.id,
      runId: r.run_id,
      type: r.type,
      state: r.status,
      idempotencyKey: r.idempotency_key,
      input: JSON.parse(r.input_json ?? '{}') as Record<string, unknown>,
      externalRef: r.external_ref,
      detail: r.detail,
      plannedAt: `${r.created_at.replace(' ', 'T')}Z`,
    }
  )
}

export interface TransitionExtras {
  readonly detail?: string
  readonly externalRef?: string
}

/**
 * Move `from → to` only while the row is still in `from` (compare-and-set), so concurrent
 * resolution settles once. Returns false when the row already left `from`; throws on an
 * illegal move or an unknown id.
 */
export function transitionOperation(
  db: Db,
  id: number,
  { from, to }: { from: OperationState; to: OperationState },
  extras: TransitionExtras = {},
): boolean {
  if (!TRANSITIONS[from].includes(to)) throw new Error(`illegal transition ${from} → ${to}`)
  const result = db
    .prepare(
      `UPDATE operations SET status = ?, detail = COALESCE(?, detail), external_ref = COALESCE(?, external_ref)
       WHERE id = ? AND status = ?`,
    )
    .run(to, extras.detail ?? null, extras.externalRef ?? null, id, from)
  if (result.changes === 1) return true
  if (!getOperation(db, id)) throw new Error(`operation ${id} not found`)
  return false
}

function move(db: Db, id: number, to: OperationState, extras?: TransitionExtras): void {
  const op = getOperation(db, id)
  if (!op) throw new Error(`operation ${id} not found`)
  const from = op.state as OperationState
  if (!(from in TRANSITIONS) || !TRANSITIONS[from].includes(to))
    throw new Error(`illegal transition ${op.state} → ${to}`)
  if (!transitionOperation(db, id, { from, to }, extras))
    throw new Error(`illegal transition ${op.state} → ${to}`)
}

export function markInFlight(db: Db, id: number): void {
  move(db, id, 'in_flight')
}

/** Settle an `in_flight` (or `uncertain`) operation. Default for an ambiguous outcome is `uncertain`. */
export function settle(db: Db, id: number, to: SettledState, extras?: TransitionExtras): void {
  move(db, id, to, extras)
}

export interface AuditRecord {
  readonly operationId: number
  readonly actor: string
  readonly action: string
  readonly detail?: string
}

/** Append an operator audit record (who, when, what). */
export function appendAudit(db: Db, a: AuditRecord): void {
  db.prepare(
    `INSERT INTO operation_audit (operation_id, actor, action, detail) VALUES (?, ?, ?, ?)`,
  ).run(a.operationId, a.actor, a.action, a.detail ?? null)
}

export function listAudit(db: Db, operationId: number) {
  const rows = db
    .prepare(
      `SELECT operation_id, actor, action, detail, created_at FROM operation_audit WHERE operation_id = ? ORDER BY id`,
    )
    .all(operationId) as {
    operation_id: number
    actor: string
    action: string
    detail: string | null
    created_at: string
  }[]
  return rows.map(r => ({
    operationId: r.operation_id,
    actor: r.actor,
    action: r.action,
    detail: r.detail,
    createdAt: r.created_at,
  }))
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
  status: Exclude<OperationRow['status'], 'uncertain'>,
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
      .filter(row => row.status !== 'failed' && row.status !== 'planned')
      .map(row => ({
        runId: row.run_id,
        type: row.type,
        status: toRowStatus(row.status),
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

/** Map a stored status to a run-recovery row status: a sent-but-unsettled write may have landed. */
const toRowStatus = (status: OperationStatus): OperationRow['status'] =>
  status === 'in_flight' || status === 'uncertain' || status === 'started'
    ? 'uncertain'
    : status === 'failed'
      ? 'failed'
      : 'verified'

/** After a restart no write is still running: an `in_flight` row may have landed → `uncertain`. */
export function uncertainAfterRestart(db: Db): number {
  const rows = db.prepare(`SELECT id FROM operations WHERE status = 'in_flight'`).all() as {
    id: number
  }[]
  const moved = rows.filter(({ id }) =>
    transitionOperation(
      db,
      id,
      { from: 'in_flight', to: 'uncertain' },
      { detail: 'in flight at restart' },
    ),
  )
  return moved.length
}

/** Runs with a write still `uncertain`, oldest first. */
export function uncertainRunIds(db: Db): string[] {
  const rows = db
    .prepare(
      `SELECT run_id FROM operations WHERE status = 'uncertain' GROUP BY run_id ORDER BY MIN(id)`,
    )
    .all() as { run_id: string }[]
  return rows.map(r => r.run_id)
}
