import type { Db } from '@learnn/storage-sqlite'

/**
 * Telegram has no threads: a reply chain's root is remembered per message, for the
 * messages users send and the ones the bot posts, so a reply resolves to its conversation.
 */
export class ThreadStore {
  constructor(private readonly db: Db) {
    db.exec(`CREATE TABLE IF NOT EXISTS telegram_message_threads (
      chat_id TEXT NOT NULL,
      message_id TEXT NOT NULL,
      thread TEXT NOT NULL,
      PRIMARY KEY (chat_id, message_id)
    )`)
  }

  record(chatId: string, messageId: string, thread: string): void {
    this.db
      .prepare(
        `INSERT INTO telegram_message_threads (chat_id, message_id, thread) VALUES (?, ?, ?)
         ON CONFLICT(chat_id, message_id) DO NOTHING`,
      )
      .run(chatId, messageId, thread)
  }

  lookup(chatId: string, messageId: string): string | undefined {
    return this.db
      .prepare('SELECT thread FROM telegram_message_threads WHERE chat_id = ? AND message_id = ?')
      .pluck()
      .get(chatId, messageId) as string | undefined
  }
}
