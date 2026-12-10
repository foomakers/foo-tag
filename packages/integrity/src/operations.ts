import type { Db } from '@learnn/shared'

export type { Db }

/**
 * Schema for the `operations` table — the record of every external effect,
 * owned by External Operations Integrity (no other context reads it). Applied
 * idempotently so `:memory:` test DBs run the same DDL as production.
 */
export const OPERATIONS_MIGRATIONS: readonly string[] = [
  `CREATE TABLE IF NOT EXISTS external_operations (
     id INTEGER PRIMARY KEY AUTOINCREMENT,
     connector TEXT NOT NULL,
     operation TEXT NOT NULL,
     idempotency_key TEXT NOT NULL,
     target TEXT,
     state TEXT NOT NULL,
     detail TEXT,
     result TEXT,
     created_at TEXT NOT NULL DEFAULT (datetime('now')),
     updated_at TEXT NOT NULL DEFAULT (datetime('now')),
     UNIQUE (idempotency_key)
   )`,
]

export function applyOperationsMigrations(db: Db): void {
  for (const statement of OPERATIONS_MIGRATIONS) db.exec(statement)
}

/**
 * Lifecycle of a recorded external effect:
 *  - `pending`   row written BEFORE the call; the call has not confirmed.
 *  - `succeeded` the external effect is confirmed.
 *  - `failed`    the call was refused/rejected/invalid; no effect, or a clean error.
 *  - `uncertain` the process may have crashed after the call but before the
 *                confirmation was recorded — reconciliation (epic #7) decides.
 */
export type OperationState = 'pending' | 'succeeded' | 'failed' | 'uncertain'

export interface OperationRow {
  id: number
  connector: string
  operation: string
  idempotencyKey: string
  target: string | null
  state: OperationState
  detail: string | null
  /** Serialized result of a succeeded effect, so a dedup replay returns it. */
  result: string | null
}

interface RawRow {
  id: number
  connector: string
  operation: string
  idempotency_key: string
  target: string | null
  state: OperationState
  detail: string | null
  result: string | null
}

function toRow(raw: RawRow): OperationRow {
  return {
    id: raw.id,
    connector: raw.connector,
    operation: raw.operation,
    idempotencyKey: raw.idempotency_key,
    target: raw.target,
    state: raw.state,
    detail: raw.detail,
    result: raw.result,
  }
}

export interface RecordSpec {
  connector: string
  operation: string
  idempotencyKey: string
  target?: string
}

/**
 * The operations ledger. `record` is the integrity primitive called BEFORE any
 * external write; it is idempotent on the idempotency key, so a retry reuses the
 * existing row (no duplicate record for one logical effect).
 */
export class OperationsStore {
  constructor(private readonly db: Db) {}

  /** Insert a `pending` row before the external call, or return the existing one. */
  record(spec: RecordSpec): OperationRow {
    const existing = this.findByIdempotencyKey(spec.idempotencyKey)
    if (existing) return existing
    const info = this.db
      .prepare(
        `INSERT INTO external_operations (connector, operation, idempotency_key, target, state)
         VALUES (?, ?, ?, ?, 'pending')`,
      )
      .run(spec.connector, spec.operation, spec.idempotencyKey, spec.target ?? null)
    return this.get(Number(info.lastInsertRowid))
  }

  private transition(
    id: number,
    state: OperationState,
    detail?: string,
    result?: string,
  ): OperationRow {
    this.db
      .prepare(
        `UPDATE external_operations SET state = ?, detail = ?, result = ?, updated_at = datetime('now') WHERE id = ?`,
      )
      .run(state, detail ?? null, result ?? null, id)
    return this.get(id)
  }

  markSucceeded(id: number, result?: string): OperationRow {
    return this.transition(id, 'succeeded', undefined, result)
  }

  markFailed(id: number, detail?: string): OperationRow {
    return this.transition(id, 'failed', detail)
  }

  markUncertain(id: number, detail?: string): OperationRow {
    return this.transition(id, 'uncertain', detail)
  }

  get(id: number): OperationRow {
    const raw = this.db.prepare(`SELECT * FROM external_operations WHERE id = ?`).get(id) as
      | RawRow
      | undefined
    if (!raw) throw new Error(`operations row not found: ${id}`)
    return toRow(raw)
  }

  findByIdempotencyKey(idempotencyKey: string): OperationRow | undefined {
    const raw = this.db
      .prepare(`SELECT * FROM external_operations WHERE idempotency_key = ?`)
      .get(idempotencyKey) as RawRow | undefined
    return raw ? toRow(raw) : undefined
  }
}

/** Minimal outcome shape a recorded write reports back to the ledger. */
export type WriteOutcome = { ok: true; result?: string } | { ok: false; detail?: string }

export interface RecordedWriteResult<R extends WriteOutcome> {
  row: OperationRow
  result: R
}

/**
 * Run an external write with the integrity guarantee that an `operations` row
 * exists BEFORE the call (AC-2 / OP-01). The row is recorded `pending` first; the
 * write then runs and the row is transitioned by its outcome:
 *  - resolves ok           → `succeeded`
 *  - resolves not-ok       → `failed` (clean error, no effect or reported refusal)
 *  - throws                → `uncertain` (the effect may have happened — epic #7)
 *
 * Idempotent: if the key's row is already `succeeded`, the write is NOT run again
 * (no silent duplicate); a prior `failed`/`pending`/`uncertain` row is retried on
 * the same identity.
 */
export async function recordedWrite<R extends WriteOutcome>(
  store: OperationsStore,
  spec: RecordSpec,
  write: () => Promise<R>,
): Promise<RecordedWriteResult<{ ok: boolean; detail?: string }> & { result: R }> {
  const row = store.record(spec)
  if (row.state === 'succeeded') {
    // Already landed on this identity: do not call the tool again. The stored
    // result lets the caller return the same effect (link) it did the first time.
    return { row, result: { ok: true, result: row.result ?? undefined } as R }
  }
  let result: R
  try {
    result = await write()
  } catch (err) {
    const updated = store.markUncertain(row.id, String(err))
    throw Object.assign(err instanceof Error ? err : new Error(String(err)), {
      operationRow: updated,
    })
  }
  const finalRow = result.ok
    ? store.markSucceeded(row.id, result.result)
    : store.markFailed(row.id, result.detail)
  return { row: finalRow, result }
}
