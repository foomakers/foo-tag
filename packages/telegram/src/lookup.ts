import type { ChannelLookup, ChannelLookupResult } from '@learnn/shared'
import { TelegramApi, TelegramApiError, type FetchLike } from './api.js'
import type { TgChat } from './types.js'

const TIMEOUT_MS = 5000
const PRESENT = ['creator', 'administrator', 'member']

function failure(error: unknown): ChannelLookupResult {
  const code = error instanceof TelegramApiError ? error.code : undefined
  if (code === 400) return { status: 'unknown' }
  return { status: code === 403 ? 'not-member' : 'unreachable' }
}

/** Looks a Telegram group up with the bot token. Only groups: their ids are negative. */
export function telegramChannelLookup(
  { botToken, botUserId }: { botToken: string; botUserId: string },
  fetch?: FetchLike,
): ChannelLookup {
  const api = new TelegramApi({ token: botToken, ...(fetch && { fetch }) })
  const call = <T>(method: string, params: object) =>
    api.call<T>(method, params, AbortSignal.timeout(TIMEOUT_MS))
  return async chatId => {
    if (!/^-\d+$/.test(chatId)) return { status: 'bad-id' }
    try {
      const chat = await call<TgChat & { title?: string }>('getChat', { chat_id: chatId })
      // The bot reads messages of groups, not posts of broadcast channels.
      if (chat.type !== 'group' && chat.type !== 'supergroup') return { status: 'unknown' }
      const { status, is_member } = await call<{ status: string; is_member?: boolean }>(
        'getChatMember',
        { chat_id: chatId, user_id: Number(botUserId) },
      )
      if (!PRESENT.includes(status) && !is_member) return { status: 'not-member' }
      return { status: 'found', name: chat.title || chatId }
    } catch (error) {
      return failure(error)
    }
  }
}
