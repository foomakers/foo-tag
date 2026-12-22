import { TelegramApiError, type TelegramApi } from '../api.js'
import type { TelegramThreadStore } from '@learnn/shared'
import { chunkHtml, renderHtml } from './render.js'

interface ProgressTarget {
  readonly channelId: string
  readonly threadTs: string
}

export interface ProgressOptions {
  sleep?: (ms: number) => Promise<void>
  now?: () => number
  /** Minimum gap between messages of one chat (Telegram allows ~20 per minute per group). */
  intervalMs?: number
}

const defaultSleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms))
const rejection = (error: unknown, fragment: string) =>
  error instanceof TelegramApiError && error.code === 400 && error.message.includes(fragment)

/** The coalesced progress message: opened once in the thread, edited in place, throttled per chat. */
export class TelegramProgressSink {
  private readonly lastAt = new Map<string, number>()
  private readonly sleep: (ms: number) => Promise<void>
  private readonly now: () => number
  private readonly intervalMs: number

  constructor(
    private readonly api: TelegramApi,
    private readonly threads: TelegramThreadStore,
    options: ProgressOptions = {},
  ) {
    this.sleep = options.sleep ?? defaultSleep
    this.now = options.now ?? Date.now
    this.intervalMs = options.intervalMs ?? 3000
  }

  async open(target: ProgressTarget, text: string): Promise<string> {
    await this.throttle(target.channelId)
    const sent = await this.withRetry(() =>
      this.api.call<{ message_id: number }>('sendMessage', {
        chat_id: target.channelId,
        text: latest(text),
        parse_mode: 'HTML',
        reply_parameters: {
          message_id: Number(target.threadTs),
          allow_sending_without_reply: true,
        },
        link_preview_options: { is_disabled: true },
      }),
    )
    await this.threads.record(target.channelId, String(sent.message_id), target.threadTs)
    return String(sent.message_id)
  }

  async update(target: ProgressTarget, messageTs: string, text: string): Promise<void | false> {
    await this.throttle(target.channelId)
    try {
      await this.withRetry(() =>
        this.api.call('editMessageText', {
          chat_id: target.channelId,
          message_id: Number(messageTs),
          text: latest(text),
          parse_mode: 'HTML',
        }),
      )
    } catch (error) {
      if (rejection(error, 'not modified')) return
      if (rejection(error, 'not found')) return false
      throw error
    }
  }

  private async throttle(channelId: string): Promise<void> {
    const wait = (this.lastAt.get(channelId) ?? -Infinity) + this.intervalMs - this.now()
    if (wait > 0 && this.intervalMs > 0) await this.sleep(wait)
    this.lastAt.set(channelId, this.now())
  }

  /** A rate-limited call waits out `retry_after` once. */
  private async withRetry<T>(call: () => Promise<T>): Promise<T> {
    try {
      return await call()
    } catch (error) {
      if (!(error instanceof TelegramApiError) || error.retryAt === undefined) throw error
      await this.sleep(Math.max(error.retryAt - this.now(), 0))
      return call()
    }
  }
}

/** One message holds 4096 characters: keep the latest output. */
const latest = (text: string): string => chunkHtml(renderHtml(text)).at(-1) ?? ''
