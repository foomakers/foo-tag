import type { ConversationPublisher, ThreadReply } from '@learnn/shared'
import { TelegramApiError, type TelegramApi } from '../api.js'
import type { ThreadStore } from '../threads.js'
import type { TgMessage } from '../types.js'
import { reactionEmoji } from './reactions.js'
import { chunkHtml, renderHtml } from './render.js'

const sleepMs = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms))

/** Posts into the reply chain (or forum topic) of a thread, rendering shared markers to HTML. */
export class TelegramConversationPublisher implements ConversationPublisher {
  constructor(
    protected readonly api: TelegramApi,
    protected readonly threads: ThreadStore,
    private readonly sleep: (ms: number) => Promise<void> = sleepMs,
    private readonly now: () => number = Date.now,
  ) {}

  /** A reaction is a courtesy: an unsupported name or a rejection never fails the run. */
  async addReaction(channelId: string, ts: string, name: string): Promise<void> {
    const emoji = reactionEmoji(name)
    if (!emoji) return
    await this.api
      .call('setMessageReaction', {
        chat_id: channelId,
        message_id: Number(ts),
        reaction: [{ type: 'emoji', emoji }],
      })
      .catch(() => undefined)
  }

  async publishInThread(reply: ThreadReply, kind: 'reply' | 'refusal' = 'reply'): Promise<void> {
    await this.sendText(reply, reply.text, { kind })
  }

  /** Sends each chunk as a reply to the thread root; returns the id of the first message. */
  async sendText(
    target: { channelId: string; threadTs: string },
    text: string,
    options: { kind?: 'reply' | 'refusal'; extra?: object } = {},
  ): Promise<string> {
    const { channelId, threadTs } = target
    const { kind = 'reply', extra = {} } = options
    const [first, ...rest] = chunkHtml(renderHtml(text))
    const ids: string[] = []
    for (const [index, chunk] of [first ?? '', ...rest].entries()) {
      const body = {
        chat_id: channelId,
        text: chunk,
        parse_mode: 'HTML',
        reply_parameters: { message_id: Number(threadTs), allow_sending_without_reply: true },
        link_preview_options: { is_disabled: true },
        ...(index === rest.length ? extra : {}),
      }
      const sent = await this.post(body, kind)
      this.threads.record(channelId, String(sent.message_id), threadTs)
      ids.push(String(sent.message_id))
    }
    return ids[0] ?? ''
  }

  /** A rate-limited plain reply waits out `retry_after` once; a refusal surfaces `retryAt`. */
  private async post(body: object, kind: 'reply' | 'refusal'): Promise<TgMessage> {
    try {
      return await this.api.call<TgMessage>('sendMessage', body)
    } catch (error) {
      if (kind === 'refusal' || !(error instanceof TelegramApiError) || error.retryAt === undefined)
        throw error
      await this.sleep(Math.max(error.retryAt - this.now(), 0))
      return this.api.call<TgMessage>('sendMessage', body)
    }
  }
}
