import { isModelInput, type ActiveRuns, type PendingInputs } from '@learnn/collaboration'
import { replyThreadTs, stripMention, type SlackMessageEvent } from '@learnn/slack'

/** One in-flight request per conversation, including its queued follow-ups. */
export class ThreadRuns implements ActiveRuns {
  private readonly active = new Map<string, string>()

  constructor(readonly pending: PendingInputs) {}

  activeJobId(channelId: string, threadTs: string, teamId?: string): string | undefined {
    return this.active.get(JSON.stringify([teamId, channelId, threadTs]))
  }

  run(
    event: SlackMessageEvent & { inputId: number; botUserId?: string },
    deliver: (e: SlackMessageEvent) => Promise<void>,
  ): Promise<void> {
    const jobId = JSON.stringify([event.teamId, event.channelId, event.eventId])
    // Older queued replies precede the mention that restarted the conversation.
    this.pending.append(jobId, event.text, { inputId: event.inputId }, event.botUserId)
    return this.drain(event, jobId, deliver)
  }

  async drain(
    event: SlackMessageEvent,
    jobId: string,
    deliver: (e: SlackMessageEvent) => Promise<void>,
  ): Promise<void> {
    const { teamId, channelId } = event
    const threadTs = replyThreadTs(event)
    const conversation = { teamId, channelId, threadTs }
    const key = JSON.stringify([teamId, channelId, threadTs])
    this.active.set(key, jobId)
    const failures: unknown[] = []
    try {
      for (;;) {
        const input = this.pending.takeNext(conversation)
        if (!input) break
        try {
          await deliver({
            ...conversation,
            eventId: input.eventId,
            userId: input.authorId ?? '',
            ts: input.messageTs ?? '',
            text: input.text,
            ...(input.eventId === event.eventId &&
              event.hasAttachments && { hasAttachments: true }),
          })
        } catch (error) {
          failures.push(error)
          // Keep FIFO on startup failure. After dispatch, a failed post cannot block replies.
          if (this.pending.release(input)) break
        }
      }
    } finally {
      this.active.delete(key)
    }
    throwDeliveryFailures(failures)
  }
}

function throwDeliveryFailures(failures: unknown[]): void {
  if (failures.length === 1) throw failures[0]
  if (failures.length > 1) throw new AggregateError(failures, 'Thread deliveries failed')
}

/**
 * Inputs for a job's next run: the pending queue (taken and cleared atomically
 * through Collaboration's contract) followed by inputs that arrived idle after
 * the previous run ended — overall FIFO. Empty ⇒ the run proceeds with none.
 */
export function composeNextRunInput(
  deps: { pending: Pick<PendingInputs, 'takePending'>; botUserId?: string },
  jobId: string,
  idleInputs: readonly string[] = [],
): string[] {
  // Registered edits retain the original Slack markup, including after a restart.
  const queued = deps.pending.takePending(jobId, (text, storedBotUserId) => {
    const botUserId = deps.botUserId ?? storedBotUserId
    if (!botUserId) {
      // Only legacy rows without a known bot need the conservative command check.
      const candidate = text.replace(/<@[^>\s]+>/g, '')
      return isModelInput(text) && isModelInput(candidate) ? text : undefined
    }
    const prompt = stripMention(text, botUserId)
    return isModelInput(prompt) ? prompt : undefined
  })
  return [...queued, ...idleInputs]
}
