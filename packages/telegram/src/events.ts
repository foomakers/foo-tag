import {
  isNote,
  type ChannelChange,
  type ChannelMessage,
  type TelegramThreadStore,
} from '@learnn/shared'
import { detectMention, stripMention, textOf, type BotIdentity } from './mention.js'
import type { TgMessage } from './types.js'

/** Workspace id of every Telegram conversation (ADR-008: opaque ids). */
export const WORKSPACE = 'telegram'

export interface MapContext extends BotIdentity {
  threads: TelegramThreadStore
}

const isBotAuthor = (message: TgMessage, bot: BotIdentity): boolean =>
  !message.from || message.from.is_bot === true || String(message.from.id) === bot.botUserId

const hasMedia = (m: TgMessage): boolean =>
  Boolean(m.document ?? m.photo?.length ?? m.video ?? m.audio ?? m.voice)

/** Thread of a message: forum topic, else the stored/replied chain root, else none (it is the root). */
async function threadOf(
  message: TgMessage,
  chatId: string,
  ctx: MapContext,
): Promise<string | undefined> {
  if (message.chat.is_forum && message.message_thread_id !== undefined)
    return String(message.message_thread_id)
  const parent = message.reply_to_message
  if (!parent) return undefined
  const parentId = String(parent.message_id)
  return (await ctx.threads.lookup(chatId, parentId)) ?? parentId
}

/** The request text of an addressed, non-note message from a human; null when to be ignored. */
function request(message: TgMessage, ctx: MapContext): string | null {
  if (isBotAuthor(message, ctx)) return null
  const replyToBot = String(message.reply_to_message?.from?.id) === ctx.botUserId
  if (!detectMention(message, ctx) && !replyToBot) return null
  const text = stripMention(textOf(message).text, ctx.botName)
  return (text === '' && !hasMedia(message)) || isNote(text) ? null : text
}

/**
 * An addressed message: a mention of the bot or a reply to one of its messages. Anything
 * else is ignored (privacy mode delivers only those, plus commands the bot does not handle).
 */
export async function toChannelMessage(
  message: TgMessage,
  updateId: number,
  ctx: MapContext,
): Promise<ChannelMessage | null> {
  const text = request(message, ctx)
  if (text === null) return null
  const chatId = String(message.chat.id)
  const ts = String(message.message_id)
  const threadTs = await threadOf(message, chatId, ctx)
  await ctx.threads.record(chatId, ts, threadTs ?? ts)
  return {
    teamId: WORKSPACE,
    channelId: chatId,
    eventId: String(updateId),
    userId: String(message.from?.id),
    text,
    ts,
    ...(threadTs !== undefined && { threadTs }),
    ...(hasMedia(message) && { hasAttachments: true }),
  }
}

/** An author's edit. Deletions are not delivered by the Bot API, so only edits exist. */
export async function toChannelChange(
  message: TgMessage,
  updateId: number,
  ctx: MapContext,
): Promise<ChannelChange | null> {
  if (isBotAuthor(message, ctx)) return null
  const chatId = String(message.chat.id)
  const messageTs = String(message.message_id)
  const threadTs =
    (await ctx.threads.lookup(chatId, messageTs)) ?? (await threadOf(message, chatId, ctx))
  return {
    kind: 'edited',
    teamId: WORKSPACE,
    channelId: chatId,
    eventId: String(updateId),
    userId: String(message.from?.id),
    messageTs,
    ...(message.edit_date !== undefined && { editedTs: String(message.edit_date) }),
    ...(threadTs !== undefined && { threadTs }),
    text: stripMention(textOf(message).text, ctx.botName),
  }
}
