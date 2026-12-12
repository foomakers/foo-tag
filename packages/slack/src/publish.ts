export interface ThreadReply {
  channelId: string
  threadTs: string
  text: string
}

/** Posts replies back to Slack, always inside the originating thread. */
export interface SlackPublisher {
  /** posted: false confirms no post. Rate limits also give a retryAt time in ms. */
  publishInThread(reply: ThreadReply, kind?: 'reply' | 'refusal'): Promise<void>
}

export class UnsentRefusal extends Error {
  constructor(
    cause: Error,
    readonly retryAt?: number,
  ) {
    super(cause.message, { cause })
  }
}

/** Only a confirmed failure of the refusal itself can reopen delivery. */
export async function publishRefusal(publisher: SlackPublisher, reply: ThreadReply): Promise<void> {
  try {
    await publisher.publishInThread(reply, 'refusal')
  } catch (error) {
    if (error instanceof Error && 'posted' in error && error.posted === false) {
      const retryAt =
        'retryAt' in error && typeof error.retryAt === 'number' ? error.retryAt : undefined
      throw new UnsentRefusal(error, retryAt)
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
