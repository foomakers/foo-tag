import type { TelegramUpdateLog } from '@learnn/shared'
import { TelegramApiError, type TelegramApi } from './api.js'
import type { TgUpdate } from './types.js'

interface PollLogger {
  warn(obj: object, msg?: string): void
  error(obj: object, msg?: string): void
}

export interface PollerDeps {
  api: TelegramApi
  log: TelegramUpdateLog
  /** Handles one persisted update; a throw is retried, then left pending for the next start. */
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
const MAX_ATTEMPTS = 3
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

  /** Handles one update, retrying in-process (bounded); a final failure stays pending for the next start. */
  private async handleOne(update: TgUpdate): Promise<void> {
    const { logger, log } = this.deps
    const migrated = update.message?.migrate_to_chat_id
    if (migrated !== undefined)
      logger.warn(
        { from: update.message?.chat.id, to: migrated },
        'telegram group migrated to a supergroup: update the channel binding',
      )
    for (let attempt = 1; ; attempt++) {
      try {
        await this.deps.handle(update)
        await log.markProcessed(update.update_id)
        return
      } catch (error) {
        const last = attempt >= MAX_ATTEMPTS || this.stopped
        logger.error(
          { err: error, updateId: update.update_id, attempt },
          last ? 'telegram update failed; kept pending' : 'telegram update failed; retrying',
        )
        if (last) return
        await sleep(this.backoff.minMs * 2 ** (attempt - 1))
      }
    }
  }

  /**
   * Never awaited by the fetch loop, and no per-chat queue: `process()` resolves only when a
   * skill run ends, and replies, `stop` and button answers must get through meanwhile. The core
   * serializes per thread.
   */
  private handleAll(updates: TgUpdate[]): void {
    for (const update of updates) if (!this.stopped) void this.handleOne(update)
  }

  private async fetchBatch(): Promise<TgUpdate[]> {
    this.abort = new AbortController()
    const { api, log, timeoutSec } = this.deps
    return api.call<TgUpdate[]>(
      'getUpdates',
      { offset: await log.offset(), timeout: timeoutSec ?? 30, allowed_updates: ALLOWED },
      this.abort.signal,
    )
  }

  private async ingest(batch: TgUpdate[]): Promise<void> {
    const { log } = this.deps
    const fresh: TgUpdate[] = []
    for (const u of batch)
      if ((await log.persist(u)).isNew || !(await log.isProcessed(u.update_id))) fresh.push(u)
    const last = batch.at(-1)
    if (last) await log.advanceOffset(last.update_id + 1)
    this.handleAll(fresh)
  }

  private async loop(): Promise<void> {
    let delay = this.backoff.minMs
    this.handleAll((await this.deps.log.pending()) as TgUpdate[])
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
