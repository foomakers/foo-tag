import type { TgMessage } from './types.js'

export interface BotIdentity {
  botUserId: string
  botName: string
}

/** Message text and its entities: the caption of a media message counts as text. */
export function textOf(message: TgMessage) {
  return message.text !== undefined
    ? { text: message.text, entities: message.entities ?? [] }
    : { text: message.caption ?? '', entities: message.caption_entities ?? [] }
}

/** True when an entity mentions this bot by `@username` or as a text mention of its user id. */
export function detectMention(message: TgMessage, bot: BotIdentity): boolean {
  const { text, entities } = textOf(message)
  const handle = `@${bot.botName}`.toLowerCase()
  return entities.some(entity =>
    entity.type === 'text_mention'
      ? String(entity.user?.id) === bot.botUserId
      : entity.type === 'mention' &&
        text.slice(entity.offset, entity.offset + entity.length).toLowerCase() === handle,
  )
}

const escape = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

/** Remove `@botName` (any case), leaving the user's actual request. */
export function stripMention(text: string, botName: string): string {
  return text
    .replace(new RegExp(`@${escape(botName)}(?![A-Za-z0-9_])`, 'gi'), '')
    .replace(/\s+/g, ' ')
    .trim()
}
