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

/** The ts a reply must be posted under: the thread root, or the message itself. */
export function replyThreadTs(event: SlackMessageEvent): string {
  return event.threadTs ?? event.ts
}
