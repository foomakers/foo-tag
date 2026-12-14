import type { SlackMessageEvent } from './events.js'

/** True when the text mentions the given bot user via Slack `<@id>` markup. */
export function detectMention(text: string, botUserId: string): boolean {
  return text.includes(`<@${botUserId}>`)
}

/** True when the event comes from any bot or from this bot itself — ignore those. */
export function isFromBotOrSelf(event: SlackMessageEvent, botUserId: string): boolean {
  return event.botId !== undefined || event.subtype === 'bot_message' || event.userId === botUserId
}

/** True when the text, after mention strip + trim, starts with `//` — a note between people. */
export function isNote(text: string, botUserId: string): boolean {
  return stripMention(text, botUserId).startsWith('//')
}

/** True when the event is an actionable mention: a human mentioning this bot, not a `//` note. */
export function isActionableMention(event: SlackMessageEvent, botUserId: string): boolean {
  return (
    event.userId !== '' &&
    !isFromBotOrSelf(event, botUserId) &&
    detectMention(event.text, botUserId) &&
    !isNote(event.text, botUserId)
  )
}

/** Remove the bot's `<@id>` mention markup, leaving the user's actual request. */
export function stripMention(text: string, botUserId: string): string {
  return text.replaceAll(`<@${botUserId}>`, '').replace(/\s+/g, ' ').trim()
}
