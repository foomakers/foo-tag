import { isNote, stripMention, type SlackPublisher } from '@learnn/slack'
import type { PendingInputs } from './pending-input.js'
import { parseSkillCommand } from './skill-command.js'

/** A thread message as ingestion sees it (raw text, mention markup included). */
export interface ThreadMessage {
  channelId: string
  threadTs: string
  userId: string
  text: string
}

/** The active-run signal: the job running in a thread, if any. */
export interface ActiveRuns {
  activeJobId(channelId: string, threadTs: string): string | undefined
}

export interface IngestDeps {
  pending: PendingInputs
  runs: ActiveRuns
  /** Existing per-channel authorization, unchanged. */
  isAuthorized(message: ThreadMessage): boolean
  /** Thread queues may still contain inputs being delivered to the active run. */
  firstInRun?: boolean
  /** Transfer responsibility for the input to the queue before waiting for Slack. */
  onQueued?(): void
  publisher: Pick<SlackPublisher, 'publishInThread'>
  botUserId: string
}

/** queued: stored for the next run · direct: no active run, caller handles it · ignored: not model input. */
export type IngestOutcome = 'queued' | 'direct' | 'ignored'

const CONTROL = /^(stop|resume)$/i

/** Notice posted in the thread when an input is queued behind an active run. */
export function presentInputQueued(): string {
  return 'Queued — I’ll use this as input for the next run.'
}

/**
 * Route an authorized thread message: while the thread's job has an active run
 * it is appended to the job's pending queue (never delivered to the run) and
 * the user is told; with no active run the caller keeps the direct path.
 * `//` notes and control commands are never model input.
 */
export async function ingestThreadMessage(
  deps: IngestDeps,
  message: ThreadMessage,
): Promise<IngestOutcome> {
  if (!deps.isAuthorized(message)) return 'ignored'
  if (isNote(message.text, deps.botUserId)) return 'ignored'
  const prompt = stripMention(message.text, deps.botUserId)
  if (parseSkillCommand(prompt) !== null || CONTROL.test(prompt)) return 'ignored'
  const jobId = deps.runs.activeJobId(message.channelId, message.threadTs)
  if (jobId === undefined) return 'direct'
  const first = deps.firstInRun ?? deps.pending.listPending(jobId).length === 0
  deps.pending.append(jobId, prompt)
  deps.onQueued?.()
  // Only announce the first follow-up queued during this run.
  if (first)
    await deps.publisher.publishInThread({
      channelId: message.channelId,
      threadTs: message.threadTs,
      text: presentInputQueued(),
    })
  return 'queued'
}
