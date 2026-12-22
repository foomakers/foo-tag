import type {
  TelegramQuestionStore,
  TelegramStore,
  TelegramThreadStore,
  TelegramUpdate,
  TelegramUpdateLog,
} from '@learnn/shared'
import type { Db } from './open.js'

/** The telegram context's tables, applied when its ports are built (as the adapter did before ports). */
export const TELEGRAM_MIGRATIONS: readonly string[] = [
  `CREATE TABLE IF NOT EXISTS telegram_message_threads (
      chat_id TEXT NOT NULL,
      message_id TEXT NOT NULL,
      thread TEXT NOT NULL,
      PRIMARY KEY (chat_id, message_id)
    )`,
  `CREATE TABLE IF NOT EXISTS telegram_updates (
      update_id INTEGER PRIMARY KEY,
      payload TEXT NOT NULL,
      processed INTEGER NOT NULL DEFAULT 0,
      received_at TEXT NOT NULL DEFAULT (datetime('now'))
    )`,
  `CREATE TABLE IF NOT EXISTS telegram_state (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    )`,
  `CREATE TABLE IF NOT EXISTS telegram_questions (
      chat_id TEXT NOT NULL,
      message_id TEXT NOT NULL,
      options TEXT NOT NULL,
      PRIMARY KEY (chat_id, message_id)
    )`,
]

class SqliteTelegramThreads implements TelegramThreadStore {
  constructor(private readonly db: Db) {}

  async record(chatId: string, messageId: string, thread: string): Promise<void> {
    this.db
      .prepare(
        `INSERT INTO telegram_message_threads (chat_id, message_id, thread) VALUES (?, ?, ?)
         ON CONFLICT(chat_id, message_id) DO NOTHING`,
      )
      .run(chatId, messageId, thread)
  }

  async lookup(chatId: string, messageId: string): Promise<string | undefined> {
    return this.db
      .prepare('SELECT thread FROM telegram_message_threads WHERE chat_id = ? AND message_id = ?')
      .pluck()
      .get(chatId, messageId) as string | undefined
  }
}

class SqliteTelegramUpdates implements TelegramUpdateLog {
  constructor(private readonly db: Db) {}

  async persist(update: TelegramUpdate): Promise<{ isNew: boolean }> {
    const result = this.db
      .prepare('INSERT OR IGNORE INTO telegram_updates (update_id, payload) VALUES (?, ?)')
      .run(update.update_id, JSON.stringify(update))
    return { isNew: result.changes === 1 }
  }

  async has(updateId: number): Promise<boolean> {
    return (
      this.db.prepare('SELECT 1 FROM telegram_updates WHERE update_id = ?').get(updateId) !==
      undefined
    )
  }

  async isProcessed(updateId: number): Promise<boolean> {
    return (
      this.db
        .prepare('SELECT processed FROM telegram_updates WHERE update_id = ?')
        .pluck()
        .get(updateId) === 1
    )
  }

  async markProcessed(updateId: number): Promise<void> {
    this.db.prepare('UPDATE telegram_updates SET processed = 1 WHERE update_id = ?').run(updateId)
  }

  async pending(): Promise<TelegramUpdate[]> {
    const rows = this.db
      .prepare('SELECT payload FROM telegram_updates WHERE processed = 0 ORDER BY update_id')
      .all() as Array<{ payload: string }>
    return rows.map(row => JSON.parse(row.payload) as TelegramUpdate)
  }

  async offset(): Promise<number> {
    const value = this.db
      .prepare("SELECT value FROM telegram_state WHERE key = 'offset'")
      .pluck()
      .get() as string | undefined
    return value === undefined ? 0 : Number(value)
  }

  async advanceOffset(offset: number): Promise<void> {
    this.db
      .prepare(
        `INSERT INTO telegram_state (key, value) VALUES ('offset', ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value
         WHERE CAST(value AS INTEGER) < CAST(excluded.value AS INTEGER)`,
      )
      .run(String(offset))
  }
}

class SqliteTelegramQuestions implements TelegramQuestionStore {
  constructor(private readonly db: Db) {}

  async save(chatId: string, messageId: string, options: string[]): Promise<void> {
    this.db
      .prepare('INSERT OR REPLACE INTO telegram_questions VALUES (?, ?, ?)')
      .run(chatId, messageId, JSON.stringify(options))
  }

  async option(chatId: string, messageId: string, index: number): Promise<string | undefined> {
    const raw = this.db
      .prepare('SELECT options FROM telegram_questions WHERE chat_id = ? AND message_id = ?')
      .pluck()
      .get(chatId, messageId) as string | undefined
    return raw === undefined ? undefined : (JSON.parse(raw) as string[])[index]
  }
}

/** The telegram ports over one database; creates its tables if missing. */
export function telegramStore(db: Db): TelegramStore {
  for (const sql of TELEGRAM_MIGRATIONS) db.exec(sql)
  return {
    threads: new SqliteTelegramThreads(db),
    updates: new SqliteTelegramUpdates(db),
    questions: new SqliteTelegramQuestions(db),
  }
}
