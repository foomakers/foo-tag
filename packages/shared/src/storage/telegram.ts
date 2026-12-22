/** A Bot API update as the log stores it: opaque but for its id. */
export interface TelegramUpdate {
  readonly update_id: number
}

/**
 * Telegram has no threads: a reply chain's root is remembered per message, for the
 * messages users send and the ones the bot posts, so a reply resolves to its conversation.
 */
export interface TelegramThreadStore {
  /** Idempotent claim on (chat, message): the first thread recorded wins; later calls write nothing. */
  record(chatId: string, messageId: string, thread: string): Promise<void>
  lookup(chatId: string, messageId: string): Promise<string | undefined>
}

/**
 * Raw update log and polling offset. Every update is stored before the offset moves
 * past it; `processed` marks the ones the core has handled.
 */
export interface TelegramUpdateLog {
  /**
   * Idempotent claim on `update_id`: of N concurrent calls exactly one is `isNew` and
   * stores the update; the rest (redeliveries) write nothing.
   */
  persist(update: TelegramUpdate): Promise<{ isNew: boolean }>
  has(updateId: number): Promise<boolean>
  isProcessed(updateId: number): Promise<boolean>
  markProcessed(updateId: number): Promise<void>
  /** Persisted updates the core has not handled yet, oldest `update_id` first. */
  pending(): Promise<TelegramUpdate[]>
  /** The `offset` for the next `getUpdates`; 0 before any. */
  offset(): Promise<number>
  /** Conditional write: stores `offset` only when above the current one; never moves back. */
  advanceOffset(offset: number): Promise<void>
}

/** Option texts of posted questions: `callback_data` (64 bytes max) carries only the index. */
export interface TelegramQuestionStore {
  /** Replaces the options of (chat, message). */
  save(chatId: string, messageId: string, options: string[]): Promise<void>
  option(chatId: string, messageId: string, index: number): Promise<string | undefined>
}

/** Telegram ports: reply chains, the update log, question options. */
export interface TelegramStore {
  readonly threads: TelegramThreadStore
  readonly updates: TelegramUpdateLog
  readonly questions: TelegramQuestionStore
}
