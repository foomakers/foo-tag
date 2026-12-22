import { TelegramApiError, type TelegramApi } from './api.js'
import type { TelegramEventLog } from './event-log.js'
import type { TgUpdate } from './types.js'

interface PollLogger {
  warn(obj: object, msg?: string): void
  error(obj: object, msg?: string): void
}

export interface PollerDeps {
  api: TelegramApi
  log: TelegramEventLog
  /** Handles one persisted update; a throw leaves it pending for the next start. */
  handle: (update: TgUpdate) => Promise<void>
  logger: PollLogger
  /** Long-poll timeout in seconds. */
  timeoutSec?: number
  backoff?: { minMs: number; maxMs: number }
}

export interface Poller {
  /** Runs until `stop()`; resolves once the loop has exited. */
  start(): Promise<void>
  stop(): Promise<void>
}

const ALLOWED = ['message', 'edited_message', 'callback_query']
const sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms))

/**
 * `getUpdates` long polling. Persist update → advance the offset → handle, so a crash
 * anywhere replays unprocessed updates without losing or duplicating any.
 */
class LongPoller implements Poller {
  private stopped = true
  private abort: AbortController | undefined
  private running: Promise<void> = Promise.resolve()
  private readonly backoff: { minMs: number; maxMs: number }

  constructor(private readonly deps: PollerDeps) {
    this.backoff = deps.backoff ?? { minMs: 1000, maxMs: 30_000 }
  }

  start(): Promise<void> {
    this.stopped = false
    this.running = this.loop()
    return this.running
  }

  async stop(): Promise<void> {
    this.stopped = true
    this.abort?.abort()
    await this.running
  }

  private async handleOne(update: TgUpdate): Promise<void> {
    const { logger, log } = this.deps
    const migrated = update.message?.migrate_to_chat_id
    if (migrated !== undefined)
      logger.warn(
        { from: update.message?.chat.id, to: migrated },
        'telegram group migrated to a supergroup: update the channel binding',
      )
    try {
      await this.deps.handle(update)
      log.markProcessed(update.update_id)
    } catch (error) {
      logger.error(
        { err: error, updateId: update.update_id },
        'telegram update failed; kept pending',
      )
    }
  }

  private async handleAll(updates: TgUpdate[]): Promise<void> {
    for (const update of updates) {
      if (this.stopped) return
      await this.handleOne(update)
    }
  }

  private fetchBatch(): Promise<TgUpdate[]> {
    this.abort = new AbortController()
    const { api, log, timeoutSec } = this.deps
    return api.call<TgUpdate[]>(
      'getUpdates',
      { offset: log.offset(), timeout: timeoutSec ?? 30, allowed_updates: ALLOWED },
      this.abort.signal,
    )
  }

  private async ingest(batch: TgUpdate[]): Promise<void> {
    const { log } = this.deps
    const fresh = batch.filter(u => log.persist(u).isNew || !log.isProcessed(u.update_id))
    const last = batch.at(-1)
    if (last) log.setOffset(Math.max(log.offset(), last.update_id + 1))
    await this.handleAll(fresh)
  }

  private async loop(): Promise<void> {
    let delay = this.backoff.minMs
    await this.handleAll(this.deps.log.pending())
    while (!this.stopped) {
      try {
        await this.ingest(await this.fetchBatch())
        delay = this.backoff.minMs
        await sleep(0)
      } catch (error) {
        if (this.stopped) return
        const retryAt = error instanceof TelegramApiError ? error.retryAt : undefined
        this.deps.logger.warn({ err: error }, 'telegram getUpdates failed; backing off')
        await sleep(Math.max(retryAt ? retryAt - Date.now() : delay, 0))
        delay = Math.min(delay * 2, this.backoff.maxMs)
      }
    }
  }
}

export function createPoller(deps: PollerDeps): Poller {
  return new LongPoller(deps)
}
