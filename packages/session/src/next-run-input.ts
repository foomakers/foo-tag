import type { ActiveRuns, PendingInputs } from '@learnn/collaboration'
import { replyThreadTs, type SlackMessageEvent } from '@learnn/slack'

/** One in-flight request per conversation, including its queued follow-ups. */
export class ThreadRuns implements ActiveRuns {
  private readonly active = new Map<string, string>()

  constructor(readonly pending: PendingInputs) {}

  activeJobId(channelId: string, threadTs: string, teamId?: string): string | undefined {
    return this.active.get(JSON.stringify([teamId, channelId, threadTs]))
  }

  async run(
    event: SlackMessageEvent,
    deliver: (e: SlackMessageEvent) => Promise<void>,
  ): Promise<void> {
    const key = JSON.stringify([event.teamId, event.channelId, replyThreadTs(event)])
    const jobId = JSON.stringify([event.teamId, event.channelId, event.eventId])
    this.active.set(key, jobId)
    try {
      await deliver(event)
      // Take one at a time. Later replies can change while this one is running.
      for (let input = this.pending.takeNext(jobId); input; input = this.pending.takeNext(jobId)) {
        await deliver({
          teamId: input.teamId,
          channelId: input.channelId,
          threadTs: input.threadTs,
          eventId: input.eventId,
          userId: input.authorId ?? '',
          ts: input.messageTs ?? '',
          text: input.text,
        })
      }
    } finally {
      this.active.delete(key)
    }
  }
}

/**
 * Inputs for a job's next run: the pending queue (taken and cleared atomically
 * through Collaboration's contract) followed by inputs that arrived idle after
 * the previous run ended — overall FIFO. Empty ⇒ the run proceeds with none.
 */
export function composeNextRunInput(
  deps: { pending: Pick<PendingInputs, 'takePending'> },
  jobId: string,
  idleInputs: readonly string[] = [],
): string[] {
  return [...deps.pending.takePending(jobId), ...idleInputs]
}
