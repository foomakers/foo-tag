import Database from 'better-sqlite3'
import { MIGRATIONS, INPUT_REFERENCE, CHANGE_PENDING } from './migrations.js'

export type Db = Database.Database

export function runMigrations(db: Db): void {
  for (const statement of MIGRATIONS) db.exec(statement)
  db.exec(`CREATE TABLE IF NOT EXISTS thread_follows (
    team_id TEXT NOT NULL,
    channel_id TEXT NOT NULL,
    thread_ts TEXT NOT NULL,
    mentioned_at_ms INTEGER NOT NULL,
    PRIMARY KEY (team_id, channel_id, thread_ts)
  )`)
  db.exec(`CREATE TABLE IF NOT EXISTS thread_follow_mentions (
    team_id TEXT NOT NULL,
    channel_id TEXT NOT NULL,
    thread_ts TEXT NOT NULL,
    mentioned_at_ms INTEGER NOT NULL,
    PRIMARY KEY (team_id, channel_id, thread_ts, mentioned_at_ms)
  )`)
  db.exec('INSERT OR IGNORE INTO thread_follow_mentions SELECT * FROM thread_follows')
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
