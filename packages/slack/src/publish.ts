export interface ThreadReply {
  channelId: string
  threadTs: string
  text: string
}

export interface Reaction {
  channelId: string
  ts: string
  name: string
}

/** Posts replies back to Slack, always inside the originating thread. */
export interface SlackPublisher {
  publishInThread(reply: ThreadReply): Promise<void>
  /** Adds an acknowledgement reaction to a message (`reactions.add`). */
  addReaction(reaction: Reaction): Promise<void>
}

/** Minimal Block Kit section block for a plain-text reply. */
export function toBlocks(
  text: string,
): Array<{ type: 'section'; text: { type: 'mrkdwn'; text: string } }> {
  return [{ type: 'section', text: { type: 'mrkdwn', text } }]
}
