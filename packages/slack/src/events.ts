import type { ChannelChange, ChannelMessage } from '@learnn/shared'
import { isActionableMention, stripMention } from './mention.js'

/** A Slack message/mention event normalized to the fields this service needs. */
export interface SlackMessageEvent {
  /** Slack workspace id. */
  teamId: string
  /** Channel the message was posted in. */
  channelId: string
  /** Envelope event id — the idempotency token for persist + dedup. */
  eventId: string
  /** Author user id. */
  userId: string
  /** Set when the message was posted by a bot (including this bot). */
  botId?: string
  /** Slack message subtype when present; `bot_message` marks a bot source. */
  subtype?: string
  /** Message text, including any `<@USER>` mention markup. */
  text: string
  /** Message timestamp (root ts when not threaded). */
  ts: string
  /** Thread root ts when the message is inside a thread. */
  threadTs?: string
  /** Set when the message carries one or more files; they are never downloaded or read. */
  hasAttachments?: boolean
  /** Set by receiveEvent only. The original denial is final, even after a grant. */
  retryRefusal?: true
}

/** A user's edit or deletion of an earlier message, normalized from `message_changed` / `message_deleted`. */
export interface SlackMessageChange {
  kind: 'edited' | 'deleted'
  teamId: string
  channelId: string
  /** Envelope event id — the idempotency token for persist + dedup. */
  eventId: string
  /** Author of the changed message. */
  userId: string
  /** ts of the message that was edited/deleted (not of the change event). */
  messageTs: string
  /** Slack revision timestamp when supplied for an edit. */
  editedTs?: string
  threadTs?: string
  /** New text (edits only). */
  text?: string
  /** Text before the change, when Slack carried it. */
  previousText?: string
}

/** Map to the neutral event: mention markup removed, bot/subtype details stay in the adapter. */
export function toChannelMessage(event: SlackMessageEvent, botUserId: string): ChannelMessage {
  return {
    teamId: event.teamId,
    channelId: event.channelId,
    eventId: event.eventId,
    userId: event.userId,
    text: stripMention(event.text, botUserId),
    ts: event.ts,
    ...(event.threadTs !== undefined ? { threadTs: event.threadTs } : {}),
    ...(event.hasAttachments !== undefined ? { hasAttachments: event.hasAttachments } : {}),
    addressed: isActionableMention(event, botUserId),
    ...(event.retryRefusal !== undefined ? { retryRefusal: event.retryRefusal } : {}),
  }
}

export function toChannelChange(change: SlackMessageChange, botUserId: string): ChannelChange {
  const { text, previousText, ...rest } = change
  return {
    ...rest,
    ...(text !== undefined ? { text: stripMention(text, botUserId) } : {}),
    ...(previousText !== undefined ? { previousText: stripMention(previousText, botUserId) } : {}),
  }
}
