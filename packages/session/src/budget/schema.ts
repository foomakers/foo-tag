import { type Db } from '@learnn/storage-sqlite'

/**
 * Budget Control tables. Additive and idempotent; every cost column is an
 * INTEGER number of micro-dollars (no floats).
 */
export const BUDGET_MIGRATIONS: readonly string[] = [
  `CREATE TABLE IF NOT EXISTS budget_tariffs (
     model TEXT PRIMARY KEY,
     input_micro_per_token INTEGER NOT NULL,
     output_micro_per_token INTEGER NOT NULL
   )`,
  `CREATE TABLE IF NOT EXISTS budget_limits (
     scope TEXT PRIMARY KEY CHECK (scope IN ('run', 'job', 'day')),
     limit_micro INTEGER NOT NULL
   )`,
  `CREATE TABLE IF NOT EXISTS budget_ledger (
     scope TEXT NOT NULL CHECK (scope IN ('run', 'job', 'day')),
     key TEXT NOT NULL,
     spent_micro INTEGER NOT NULL DEFAULT 0,
     PRIMARY KEY (scope, key)
   )`,
  `CREATE TABLE IF NOT EXISTS blocks (
     id INTEGER PRIMARY KEY AUTOINCREMENT,
     type TEXT NOT NULL,
     scope TEXT NOT NULL,
     reason TEXT NOT NULL,
     day TEXT NOT NULL,
     cleared_at TEXT
   )`,
  `CREATE INDEX IF NOT EXISTS blocks_active ON blocks (type, cleared_at)`,
]

export function applyBudgetSchema(db: Db): void {
  for (const statement of BUDGET_MIGRATIONS) db.exec(statement)
}
