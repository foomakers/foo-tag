import type { Db } from '@learnn/shared'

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
     created_at TEXT NOT NULL DEFAULT (datetime('now'))
   )`,
  `CREATE TABLE IF NOT EXISTS operation_keys (
     key TEXT PRIMARY KEY,
     run_id TEXT NOT NULL,
     status TEXT NOT NULL,
     updated_at TEXT NOT NULL DEFAULT (datetime('now'))
   )`,
]

/** Apply the integrity schema to an open database. */
export function runIntegrityMigrations(db: Db): void {
  for (const statement of INTEGRITY_MIGRATIONS) db.exec(statement)
}
