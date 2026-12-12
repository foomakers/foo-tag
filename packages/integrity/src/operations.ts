import type { Db } from '@learnn/shared'

/**
 * Schema for the `external_operations` table — the record of every external effect,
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

interface RecordSpec {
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
        `INSERT INTO external_operations (connector, operation, idempotency_key, target, state)
       VALUES (@connector, @operation, @idempotencyKey, @target, 'pending')
       ON CONFLICT(idempotency_key) DO UPDATE SET state = 'pending', updated_at = datetime('now')
       WHERE state = 'failed'`,
      )
      .run(spec)
    return row.changes === 1
  }

  finish(key: string, state: 'succeeded' | 'failed' | 'uncertain', result?: string): void {
    this.db
      .prepare(
        `UPDATE external_operations SET state = ?, result = ?, updated_at = datetime('now')
       WHERE idempotency_key = ? AND state = 'pending'`,
      )
      .run(state, result ?? null, key)
  }
}

/** Record before forwarding. Never serialize thrown errors or credentials. */
export async function recordedWrite(
  store: OperationsStore,
  spec: RecordSpec,
  write: () => Promise<{ ok: boolean; result?: string }>,
): Promise<void> {
  if (!store.record(spec)) return
  try {
    const result = await write()
    store.finish(spec.idempotencyKey, result.ok ? 'succeeded' : 'failed', result.result)
  } catch {
    store.finish(spec.idempotencyKey, 'uncertain')
  }
}
