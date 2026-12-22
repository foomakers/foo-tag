import type { QuestionPost, QuestionPublisher } from '@learnn/shared'
import type { Db } from '@learnn/storage-sqlite'
import { plainText } from '@learnn/shared'
import type { TelegramApi } from '../api.js'
import type { ThreadStore } from '../threads.js'
import { TelegramConversationPublisher } from './conversation.js'
import { renderHtml } from './render.js'

/** Per-chat+user id of the callback query being answered, so a refusal can alert on it. */
export type CallbackAlerts = Map<string, string>
export const alertKey = (channelId: string, userId: string) => `${channelId}:${userId}`

/** Option texts of posted questions: `callback_data` (64 bytes max) carries only the index. */
export class QuestionOptions {
  constructor(private readonly db: Db) {
    db.exec(`CREATE TABLE IF NOT EXISTS telegram_questions (
      chat_id TEXT NOT NULL,
      message_id TEXT NOT NULL,
      options TEXT NOT NULL,
      PRIMARY KEY (chat_id, message_id)
    )`)
  }

  save(chatId: string, messageId: string, options: string[]): void {
    this.db
      .prepare('INSERT OR REPLACE INTO telegram_questions VALUES (?, ?, ?)')
      .run(chatId, messageId, JSON.stringify(options))
  }

  option(chatId: string, messageId: string, index: number): string | undefined {
    const raw = this.db
      .prepare('SELECT options FROM telegram_questions WHERE chat_id = ? AND message_id = ?')
      .pluck()
      .get(chatId, messageId) as string | undefined
    return raw === undefined ? undefined : (JSON.parse(raw) as string[])[index]
  }
}

/** Questions as inline keyboards; a refused answerer gets a callback alert (no ephemeral messages). */
export class TelegramQuestionPublisher
  extends TelegramConversationPublisher
  implements QuestionPublisher
{
  private readonly options: QuestionOptions
  private readonly alerts: CallbackAlerts

  constructor(
    api: TelegramApi,
    threads: ThreadStore,
    extras: {
      db: Db
      alerts: CallbackAlerts
      sleep?: (ms: number) => Promise<void>
      now?: () => number
    },
  ) {
    super(api, threads, extras.sleep, extras.now)
    this.alerts = extras.alerts
    this.options = new QuestionOptions(extras.db)
  }

  async postQuestion(post: QuestionPost): Promise<string> {
    const keyboard = post.options.map((text, index) => [
      { text, callback_data: `q:${post.questionId}:${index}` },
    ])
    const id = await this.sendText(post, post.prompt, {
      extra: { reply_markup: { inline_keyboard: keyboard } },
    })
    this.options.save(post.channelId, id, post.options)
    return id
  }

  async resolveQuestion(
    channelId: string,
    messageTs: string,
    prompt: string,
    chosen: string,
  ): Promise<void> {
    await this.api
      .call('editMessageText', {
        chat_id: channelId,
        message_id: Number(messageTs),
        text: renderHtml(`${prompt}\n\n✔ ${chosen}`),
        parse_mode: 'HTML',
        reply_markup: { inline_keyboard: [] },
      })
      .catch(error => {
        if ((error as { code?: number }).code !== 400) throw error
      })
  }

  async postEphemeral(
    channelId: string,
    userId: string,
    threadTs: string,
    text: string,
  ): Promise<void> {
    const key = alertKey(channelId, userId)
    const callbackId = this.alerts.get(key)
    if (callbackId === undefined) {
      await this.sendText({ channelId, threadTs }, text)
      return
    }
    this.alerts.delete(key)
    await this.api.call('answerCallbackQuery', {
      callback_query_id: callbackId,
      text: plainText(text).slice(0, 200),
      show_alert: true,
    })
  }
}
