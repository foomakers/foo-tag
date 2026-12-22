import type { AnswerHandler, ChannelAnswer } from '@learnn/shared'
import type { Db } from '@learnn/storage-sqlite'
import type { TelegramApi } from './api.js'
import { WORKSPACE } from './events.js'
import { alertKey, QuestionOptions, type CallbackAlerts } from './publish/questions.js'
import type { TgCallbackQuery } from './types.js'

export interface CallbackDeps {
  api: TelegramApi
  db: Db
  alerts: CallbackAlerts
  answers: AnswerHandler<unknown>
}

const BUTTON = /^q:(\d+):(\d+)$/

function toAnswer(query: TgCallbackQuery, options: QuestionOptions): ChannelAnswer | undefined {
  const click = BUTTON.exec(query.data ?? '')
  const { message } = query
  if (!click || !message) return undefined
  const channelId = String(message.chat.id)
  const option = options.option(channelId, String(message.message_id), Number(click[2]))
  if (option === undefined) return undefined
  return {
    teamId: WORKSPACE,
    channelId,
    userId: String(query.from.id),
    questionId: Number(click[1]),
    option,
    actionKey: query.id,
    messageTs: String(message.message_id),
  }
}

/**
 * Button click → `ChannelAnswer`. The pick is resolved durably first, then the effects run;
 * the callback is answered once — by a refusal alert if there is one, else plainly.
 */
export function createCallbackHandler(
  deps: CallbackDeps,
): (query: TgCallbackQuery) => Promise<void> {
  const options = new QuestionOptions(deps.db)
  return async query => {
    const answer = toAnswer(query, options)
    const slot = answer && alertKey(answer.channelId, answer.userId)
    try {
      if (!answer || !slot) return
      deps.alerts.set(slot, query.id)
      await deps.answers.respond(answer, deps.answers.resolve(answer))
    } finally {
      // A consumed slot means a refusal already answered the callback with an alert.
      const alerted = slot !== undefined && !deps.alerts.has(slot)
      if (slot) deps.alerts.delete(slot)
      if (!alerted)
        await deps.api.call('answerCallbackQuery', { callback_query_id: query.id }).catch(() => {})
    }
  }
}
