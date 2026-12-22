import type { Db } from '@learnn/storage-sqlite'
import type { TgUpdate } from './types.js'

/**
 * Raw update log and polling offset, in tables of the adapter's own. Every update is
 * stored before the offset moves past it; `processed` marks the ones the core has handled.
 */
export class TelegramEventLog {
  constructor(private readonly db: Db) {
    db.exec(`CREATE TABLE IF NOT EXISTS telegram_updates (
      update_id INTEGER PRIMARY KEY,
      payload TEXT NOT NULL,
      processed INTEGER NOT NULL DEFAULT 0,
      received_at TEXT NOT NULL DEFAULT (datetime('now'))
    )`)
    db.exec(`CREATE TABLE IF NOT EXISTS telegram_state (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    )`)
  }

  /** False when this update id was already recorded (a redelivery). */
  persist(update: TgUpdate): { isNew: boolean } {
    const result = this.db
      .prepare('INSERT OR IGNORE INTO telegram_updates (update_id, payload) VALUES (?, ?)')
      .run(update.update_id, JSON.stringify(update))
    return { isNew: result.changes === 1 }
  }

  has(updateId: number): boolean {
    return (
      this.db.prepare('SELECT 1 FROM telegram_updates WHERE update_id = ?').get(updateId) !==
      undefined
    )
  }

  isProcessed(updateId: number): boolean {
    return (
      this.db
        .prepare('SELECT processed FROM telegram_updates WHERE update_id = ?')
        .pluck()
        .get(updateId) === 1
    )
  }

  markProcessed(updateId: number): void {
    this.db.prepare('UPDATE telegram_updates SET processed = 1 WHERE update_id = ?').run(updateId)
  }

  /** Persisted updates the core has not handled yet, oldest first. */
  pending(): TgUpdate[] {
    const rows = this.db
      .prepare('SELECT payload FROM telegram_updates WHERE processed = 0 ORDER BY update_id')
      .all() as Array<{ payload: string }>
    return rows.map(row => JSON.parse(row.payload) as TgUpdate)
  }

  /** The `offset` for the next `getUpdates`: one past the last update stored. */
  offset(): number {
    const value = this.db
      .prepare("SELECT value FROM telegram_state WHERE key = 'offset'")
      .pluck()
      .get() as string | undefined
    return value === undefined ? 0 : Number(value)
  }

  setOffset(offset: number): void {
    this.db
      .prepare(
        `INSERT INTO telegram_state (key, value) VALUES ('offset', ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
      )
      .run(String(offset))
  }
}
