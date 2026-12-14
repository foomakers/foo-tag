export interface ThreadReply {
  channelId: string
  threadTs: string
  broadcast?: boolean
  text: string
}

/** Posts replies back to Slack, always inside the originating thread. */
export interface SlackPublisher {
  addReaction(channelId: string, ts: string, name: string): Promise<void>
  publishInThread(reply: ThreadReply): Promise<void>
}

/** Minimal Block Kit section block for a plain-text reply. */
export function toBlocks(
  text: string,
): Array<{ type: 'section'; text: { type: 'mrkdwn'; text: string } }> {
  return [{ type: 'section', text: { type: 'mrkdwn', text } }]
}
