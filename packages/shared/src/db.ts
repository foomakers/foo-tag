import Database from 'better-sqlite3'

export type Db = Database.Database

/**
 * Schema and migrations for the raw event log and the registered inputs.
 * Applied idempotently on every open so tests on `:memory:` run the same DDL
 * as production.
 */
export const MIGRATIONS: readonly string[] = [
  `CREATE TABLE IF NOT EXISTS raw_events (
     id INTEGER PRIMARY KEY AUTOINCREMENT,
     team_id TEXT NOT NULL,
     channel_id TEXT NOT NULL,
     event_id TEXT NOT NULL,
     payload TEXT NOT NULL,
     received_at TEXT NOT NULL DEFAULT (datetime('now')),
     UNIQUE (team_id, channel_id, event_id)
   )`,
  `CREATE TABLE IF NOT EXISTS pending_refusals (
     team_id TEXT NOT NULL,
     channel_id TEXT NOT NULL,
     event_id TEXT NOT NULL,
     thread_ts TEXT NOT NULL,
     PRIMARY KEY (team_id, channel_id, event_id)
   )`,
  `CREATE TABLE IF NOT EXISTS inputs (
     id INTEGER PRIMARY KEY AUTOINCREMENT,
     team_id TEXT NOT NULL,
     channel_id TEXT NOT NULL,
     event_id TEXT NOT NULL,
     thread_ts TEXT NOT NULL,
     text TEXT NOT NULL,
     created_at TEXT NOT NULL DEFAULT (datetime('now')),
     UNIQUE (team_id, channel_id, event_id)
   )`,
  `CREATE TABLE IF NOT EXISTS pending_inputs (
     seq INTEGER PRIMARY KEY AUTOINCREMENT,
     job_id TEXT NOT NULL,
     text TEXT NOT NULL,
     created_at TEXT NOT NULL DEFAULT (datetime('now'))
   )`,
  'CREATE INDEX IF NOT EXISTS pending_inputs_job ON pending_inputs (job_id, seq)',
  // A row is `sending` from before the provider call; `accepted` once the provider answered.
  `CREATE TABLE IF NOT EXISTS pending_deliveries (
     seq INTEGER PRIMARY KEY,
     state TEXT NOT NULL CHECK (state IN ('sending', 'accepted'))
   )`,
  // Connector availability + durable queue. Same DDL as @learnn/connectors' CONNECTOR_MIGRATIONS
  // (shared cannot import connectors); idempotent, so both may run.
  `CREATE TABLE IF NOT EXISTS connector_state (
     connector TEXT PRIMARY KEY,
     status TEXT NOT NULL,
     reason TEXT,
     updated_at TEXT NOT NULL DEFAULT (datetime('now'))
   )`,
  `CREATE TABLE IF NOT EXISTS connector_queue (
     id INTEGER PRIMARY KEY AUTOINCREMENT,
     connector TEXT NOT NULL,
     payload TEXT NOT NULL,
     status TEXT NOT NULL DEFAULT 'queued',
     created_at TEXT NOT NULL DEFAULT (datetime('now'))
   )`,
]

export function runMigrations(db: Db): void {
  for (const statement of MIGRATIONS) db.exec(statement)
}

/** Open the running service's database for writes without creating or migrating it. */
export function openExistingDb(path: string): Db {
  return new Database(path, { fileMustExist: true })
}

/** Open a SQLite database in WAL mode with the schema applied. */
export function openDb(path: string): Db {
  const db = new Database(path)
  db.pragma('journal_mode = WAL')
  runMigrations(db)
  return db
}
