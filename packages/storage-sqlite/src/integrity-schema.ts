import type { Db } from './open.js'

/**
 * Integrity owns its own tables (bounded-context rule): the run manifests and
 * the `operations` audit log. Applied idempotently so `:memory:` tests run the
 * same DDL as production.
 */
export const INTEGRITY_MIGRATIONS: readonly string[] = [
  `CREATE TABLE IF NOT EXISTS manifests (
     id INTEGER PRIMARY KEY AUTOINCREMENT,
     run_id TEXT NOT NULL,
     manifest_json TEXT NOT NULL,
     verified INTEGER NOT NULL DEFAULT 0,
     created_at TEXT NOT NULL DEFAULT (datetime('now'))
   )`,
  `CREATE TABLE IF NOT EXISTS operations (
     id INTEGER PRIMARY KEY AUTOINCREMENT,
     run_id TEXT NOT NULL,
     type TEXT NOT NULL,
     status TEXT NOT NULL,
     detail TEXT,
     idempotency_key TEXT,
     input_json TEXT,
     external_ref TEXT,
     created_at TEXT NOT NULL DEFAULT (datetime('now'))
   )`,
  `CREATE TABLE IF NOT EXISTS operation_audit (
     id INTEGER PRIMARY KEY AUTOINCREMENT,
     operation_id INTEGER NOT NULL,
     actor TEXT NOT NULL,
     action TEXT NOT NULL,
     detail TEXT,
     created_at TEXT NOT NULL DEFAULT (datetime('now'))
   )`,
  `CREATE TABLE IF NOT EXISTS operation_keys (
     key TEXT PRIMARY KEY,
     run_id TEXT NOT NULL,
     status TEXT NOT NULL,
     updated_at TEXT NOT NULL DEFAULT (datetime('now'))
   )`,
]

/** Lifecycle columns added to a pre-existing two-state `operations` table. */
const OPERATION_COLUMNS = ['idempotency_key', 'input_json', 'external_ref', 'call_key'] as const

/** Apply the integrity schema to an open database; idempotent, upgrades legacy tables in place. */
export function runIntegrityMigrations(db: Db): void {
  for (const statement of INTEGRITY_MIGRATIONS) db.exec(statement)
  const have = new Set(
    (db.prepare(`PRAGMA table_info(operations)`).all() as { name: string }[]).map(c => c.name),
  )
  for (const col of OPERATION_COLUMNS)
    if (!have.has(col)) db.exec(`ALTER TABLE operations ADD COLUMN ${col} TEXT`)
  // After the column exists on an upgraded table; one row per (call, run).
  db.exec(
    `CREATE UNIQUE INDEX IF NOT EXISTS operations_call_key ON operations (call_key, run_id) WHERE call_key IS NOT NULL`,
  )
}
