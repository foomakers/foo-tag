import { tableColumns, type Db } from '@learnn/shared'

/**
 * Schema for the `external_operations` table — the record of every external effect,
 * owned by External Operations Integrity (no other context reads it). Applied
 * idempotently so `:memory:` test DBs run the same DDL as production.
 */
export const OPERATIONS_MIGRATIONS: readonly string[] = [
  `CREATE TABLE IF NOT EXISTS external_operations (
     id INTEGER PRIMARY KEY AUTOINCREMENT,
     run_id TEXT,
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
  if (!tableColumns(db, 'external_operations').includes('run_id'))
    db.exec('ALTER TABLE external_operations ADD COLUMN run_id TEXT')
}

interface RecordSpec {
  runId: string
  connector: string
  operation: string
  idempotencyKey: string
  target: string
}

/** #29 ledger. Only definite rejections can be retried without reconciliation. */
export class OperationsStore {
  constructor(private readonly db: Db) {}

  record(spec: RecordSpec): boolean {
    const row = this.db
      .prepare(
        `INSERT INTO external_operations (run_id, connector, operation, idempotency_key, target, state)
       VALUES (@runId, @connector, @operation, @idempotencyKey, @target, 'pending')
       ON CONFLICT(idempotency_key) DO UPDATE SET run_id = excluded.run_id, state = 'pending', updated_at = datetime('now')
       WHERE state = 'failed'`,
      )
      .run(spec)
    return row.changes === 1
  }

  finish(spec: RecordSpec, state: 'succeeded' | 'failed' | 'uncertain', result?: string): boolean {
    const row = this.db
      .prepare(
        `UPDATE external_operations SET state = ?, result = ?, updated_at = datetime('now')
       WHERE idempotency_key = ? AND run_id = ? AND state = 'pending'`,
      )
      .run(state, result ?? null, spec.idempotencyKey, spec.runId)
    return row.changes === 1
  }
}

/** Only the caller that claimed and confirmed this operation receives its receipt. */
export async function recordedWrite<T>(
  store: OperationsStore,
  spec: RecordSpec,
  write: () => Promise<T | undefined>,
) {
  if (!store.record(spec)) return
  try {
    const result = await write()
    if (!result) {
      store.finish(spec, 'failed')
      return
    }
    if (store.finish(spec, 'succeeded', JSON.stringify(result)))
      return { runId: spec.runId, target: spec.target, result }
  } catch {
    store.finish(spec, 'uncertain')
  }
  return undefined
}
