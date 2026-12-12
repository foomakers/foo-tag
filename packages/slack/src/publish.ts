export interface ThreadReply {
  channelId: string
  threadTs: string
  text: string
}

/** Posts replies back to Slack, always inside the originating thread. */
export interface SlackPublisher {
  /** A rejection with posted: false confirms that Slack did not post the message. */
  publishInThread(reply: ThreadReply, kind?: 'reply' | 'refusal'): Promise<void>
}

export class UnsentRefusal extends Error {}

/** Only a confirmed failure of the refusal itself can reopen delivery. */
export async function publishRefusal(publisher: SlackPublisher, reply: ThreadReply): Promise<void> {
  try {
    await publisher.publishInThread(reply, 'refusal')
  } catch (error) {
    if (error instanceof Error && 'posted' in error && error.posted === false) {
      throw new UnsentRefusal(error.message, { cause: error })
    }
    throw error
  }
}

/** Minimal Block Kit section block for a plain-text reply. */
export function toBlocks(
  text: string,
): Array<{ type: 'section'; text: { type: 'mrkdwn'; text: string } }> {
  return [{ type: 'section', text: { type: 'mrkdwn', text } }]
}
