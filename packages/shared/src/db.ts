import Database from 'better-sqlite3'

export type Db = Database.Database

const INPUT_REFERENCE = 'input_id INTEGER REFERENCES inputs(id) ON DELETE CASCADE'
// Receipts from earlier releases stay deduplicated.
const CHANGE_PENDING = 'change_pending INTEGER NOT NULL DEFAULT 0'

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
     ${CHANGE_PENDING},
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
     message_ts TEXT,
     consumed_at TEXT,
     revoked_at TEXT,
     created_at TEXT NOT NULL DEFAULT (datetime('now')),
     UNIQUE (team_id, channel_id, event_id)
   )`,
  `CREATE TABLE IF NOT EXISTS pending_inputs (
     seq INTEGER PRIMARY KEY AUTOINCREMENT,
     job_id TEXT NOT NULL,
     text TEXT NOT NULL,
     channel_id TEXT,
     message_ts TEXT,
     team_id TEXT,
     thread_ts TEXT,
     author_id TEXT,
     bot_user_id TEXT,
     edited_ts TEXT,
     prior_text TEXT,
     ${INPUT_REFERENCE},
     created_at TEXT NOT NULL DEFAULT (datetime('now'))
   )`,
  'CREATE INDEX IF NOT EXISTS pending_inputs_job ON pending_inputs (job_id, seq)',
  // Durable FIFO of jobs waiting for a skill-run slot; order is `seq`, never a timestamp.
  `CREATE TABLE IF NOT EXISTS queued_jobs (
     seq INTEGER PRIMARY KEY AUTOINCREMENT,
     job_ref TEXT NOT NULL UNIQUE,
     payload TEXT NOT NULL,
     enqueued_at TEXT NOT NULL DEFAULT (datetime('now'))
   )`,
  // Recoverable until the executor takes the job, retaining its FIFO position.
  `CREATE TABLE IF NOT EXISTS starting_jobs (
     seq INTEGER PRIMARY KEY,
     job_ref TEXT NOT NULL UNIQUE,
     payload TEXT NOT NULL,
     enqueued_at TEXT NOT NULL
   )`,
  // A provider open may have succeeded. Retain the request for reconciliation, never replay it.
  `CREATE TABLE IF NOT EXISTS unconfirmed_starts (
     job_ref TEXT PRIMARY KEY,
     payload TEXT NOT NULL
   )`,
  // Refused jobs are never executable again. Only the thread reply needs delivery.
  `CREATE TABLE IF NOT EXISTS job_refusals (
     job_ref TEXT PRIMARY KEY,
     channel_id TEXT NOT NULL,
     thread_ts TEXT NOT NULL,
     text TEXT NOT NULL
   )`,
  // The single scheduler publishes its live skill-slot count for read-only clients.
  `CREATE TABLE IF NOT EXISTS admission_status (
     id INTEGER PRIMARY KEY CHECK (id = 1),
     active_skills INTEGER NOT NULL CHECK (active_skills >= 0)
   )`,
  // A row is `sending` from before the provider call; `accepted` once the provider answered.
  `CREATE TABLE IF NOT EXISTS pending_deliveries (
     seq INTEGER PRIMARY KEY,
     state TEXT NOT NULL CHECK (state IN ('sending', 'accepted'))
   )`,
  // Clarifying questions with option buttons. `allowed_answerers` / `options` are JSON arrays;
  // answerers are Slack user ids only. `expires_at` is epoch ms.
  `CREATE TABLE IF NOT EXISTS questions (
     id INTEGER PRIMARY KEY AUTOINCREMENT,
     team_id TEXT NOT NULL,
     channel_id TEXT NOT NULL,
     thread_ts TEXT NOT NULL,
     job_id TEXT NOT NULL,
     action TEXT NOT NULL,
     prompt TEXT NOT NULL,
     options TEXT NOT NULL,
     allowed_answerers TEXT NOT NULL,
     expires_at INTEGER NOT NULL,
     status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'closed')),
     chosen_option TEXT,
     closed_by TEXT,
     message_ts TEXT,
     created_at TEXT NOT NULL DEFAULT (datetime('now'))
   )`,
  // Every accepted click. `action_key` dedups a retried interaction; `closing` marks the winner.
  `CREATE TABLE IF NOT EXISTS question_answers (
     id INTEGER PRIMARY KEY AUTOINCREMENT,
     question_id INTEGER NOT NULL REFERENCES questions(id) ON DELETE CASCADE,
     actor_id TEXT NOT NULL,
     option TEXT NOT NULL,
     action_key TEXT NOT NULL,
     closing INTEGER NOT NULL DEFAULT 0,
     created_at TEXT NOT NULL DEFAULT (datetime('now')),
     UNIQUE (question_id, action_key)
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
  // Tracker answered in a channel's thread; the repository declaration always wins over it.
  `CREATE TABLE IF NOT EXISTS channel_trackers (
     team_id TEXT NOT NULL,
     channel_id TEXT NOT NULL,
     tracker TEXT NOT NULL,
     updated_at TEXT NOT NULL DEFAULT (datetime('now')),
     PRIMARY KEY (team_id, channel_id)
   )`,
]

export function runMigrations(db: Db): void {
  for (const statement of MIGRATIONS) db.exec(statement)
  // Upgrade existing tables before creating indexes on new columns.
  for (const [table, columns] of [
    ['raw_events', [CHANGE_PENDING]],
    ['inputs', ['message_ts TEXT', 'consumed_at TEXT', 'revoked_at TEXT']],
    [
      'pending_inputs',
      [
        'channel_id TEXT',
        'message_ts TEXT',
        'team_id TEXT',
        'thread_ts TEXT',
        'author_id TEXT',
        'bot_user_id TEXT',
        'edited_ts TEXT',
        'prior_text TEXT',
        INPUT_REFERENCE,
      ],
    ],
  ] as const) {
    const cols = db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]
    for (const ddl of columns) {
      const name = ddl.split(' ')[0]
      if (!cols.some(c => c.name === name)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${ddl}`)
    }
  }
  db.exec(
    'CREATE INDEX IF NOT EXISTS inputs_message ON inputs (team_id, channel_id, thread_ts, message_ts)',
  )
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
