import type { Db } from './open.js'
import { tableColumns } from './read.js'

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
  `CREATE TABLE IF NOT EXISTS budget_subscription_tariffs (
     provider TEXT NOT NULL,
     model TEXT NOT NULL,
     PRIMARY KEY (provider, model)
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
  `CREATE TABLE IF NOT EXISTS budget_settlements (id TEXT PRIMARY KEY)`,
  `CREATE TABLE IF NOT EXISTS blocks (
     id INTEGER PRIMARY KEY AUTOINCREMENT,
     type TEXT NOT NULL,
     scope TEXT NOT NULL,
     reason TEXT NOT NULL,
     day TEXT NOT NULL,
     cleared_at TEXT
   )`,
  `CREATE TABLE IF NOT EXISTS budget_provider_caps (
     provider TEXT PRIMARY KEY,
     cap_micro INTEGER NOT NULL
   )`,
  `CREATE TABLE IF NOT EXISTS budget_provider_months (
     month TEXT NOT NULL,
     provider TEXT NOT NULL,
     spent_micro INTEGER NOT NULL DEFAULT 0,
     PRIMARY KEY (month, provider)
   )`,
  `CREATE TABLE IF NOT EXISTS budget_cap_alerts (
     month TEXT NOT NULL,
     provider TEXT NOT NULL,
     spent_micro INTEGER NOT NULL,
     cap_micro INTEGER NOT NULL,
     at TEXT NOT NULL,
     PRIMARY KEY (month, provider)
   )`,
  `CREATE INDEX IF NOT EXISTS blocks_active ON blocks (type, cleared_at)`,
]

/** Pilot KPI tables (session owns them). */
export const PILOT_MIGRATIONS: readonly string[] = [
  `CREATE TABLE IF NOT EXISTS pilot_jobs (job_id TEXT PRIMARY KEY)`,
  `CREATE TABLE IF NOT EXISTS pilot_skills (repo TEXT NOT NULL, skill TEXT NOT NULL, PRIMARY KEY(repo, skill))`,
  `CREATE TABLE IF NOT EXISTS pilot_mentions (event_id TEXT PRIMARY KEY)`,
  `CREATE TABLE IF NOT EXISTS pilot_answers (event_id TEXT PRIMARY KEY REFERENCES pilot_mentions(event_id))`,
  `CREATE TABLE IF NOT EXISTS session_timings (
      correlation TEXT NOT NULL, kind TEXT NOT NULL, started_ms INTEGER NOT NULL,
      observed_ms INTEGER NOT NULL, PRIMARY KEY (correlation, kind))`,
]

const THREAD_RUNS_MIGRATION = `CREATE TABLE IF NOT EXISTS thread_runs (
  id TEXT PRIMARY KEY, team_id TEXT NOT NULL, channel_id TEXT NOT NULL, thread_ts TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('queued', 'running')), at TEXT NOT NULL)`

export function applyBudgetSchema(db: Db): void {
  for (const statement of BUDGET_MIGRATIONS) db.exec(statement)
  const columns = tableColumns(db, 'budget_provider_months')
  for (const name of ['input_tokens', 'output_tokens'])
    if (!columns.includes(name))
      db.exec(`ALTER TABLE budget_provider_months ADD COLUMN ${name} INTEGER NOT NULL DEFAULT 0`)
}

/** Apply the session schema (budget, pilot and thread run tables); idempotent. A read-only handle is left untouched. */
export function runSessionMigrations(db: Db): void {
  if (db.readonly) return
  applyBudgetSchema(db)
  for (const statement of PILOT_MIGRATIONS) db.exec(statement)
  db.exec(THREAD_RUNS_MIGRATION)
}
