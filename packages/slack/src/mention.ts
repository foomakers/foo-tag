import type { SlackMessageEvent } from './events.js'

/** True when the text mentions the given bot user via Slack `<@id>` markup. */
export function detectMention(text: string, botUserId: string): boolean {
  return text.includes(`<@${botUserId}>`)
}

/** True when the event comes from any bot or from this bot itself — ignore those. */
export function isFromBotOrSelf(event: SlackMessageEvent, botUserId: string): boolean {
  return (
    event.botId !== undefined ||
    event.subtype === 'bot_message' ||
    event.userId === botUserId
  )
}

/** True when the event is an actionable mention: a human mentioning this bot. */
export function isActionableMention(event: SlackMessageEvent, botUserId: string): boolean {
  return !isFromBotOrSelf(event, botUserId) && detectMention(event.text, botUserId)
}

/** Remove the bot's `<@id>` mention markup, leaving the user's actual request. */
export function stripMention(text: string, botUserId: string): string {
  return text.replaceAll(`<@${botUserId}>`, '').replace(/\s+/g, ' ').trim()
}
