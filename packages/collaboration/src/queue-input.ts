import { stripMention, type SlackPublisher } from '@learnn/slack'
import type { PendingInputs } from './pending-input.js'
import { parseSkillCommand } from './skill-command.js'

/** A thread message as ingestion sees it (raw text, mention markup included). */
export interface ThreadMessage {
  /** A registered reply keeps its text and Slack identity in the input store. */
  inputId?: number
  teamId?: string
  channelId: string
  threadTs: string
  userId: string
  text: string
  /** Slack ts of the message; lets a later edit/delete find the queued input. */
  ts?: string
}

/** The active-run signal: the job running in a thread, if any. */
export interface ActiveRuns {
  activeJobId(channelId: string, threadTs: string, teamId?: string): string | undefined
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

export function isThreadControl(prompt: string): boolean {
  return /^(stop|resume)$/i.test(prompt)
}

/** Check the stripped message again after edits, including when building history. */
export function isModelInput(prompt: string): boolean {
  const text = prompt.trim()
  return !text.startsWith('//') && !isThreadControl(text) && parseSkillCommand(text) === null
}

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
  const prompt = stripMention(message.text, deps.botUserId)
  if (!isModelInput(prompt)) return 'ignored'
  const jobId = deps.runs.activeJobId(message.channelId, message.threadTs, message.teamId)
  if (jobId === undefined) return 'direct'
  const first = deps.firstInRun ?? deps.pending.listPending(jobId).length === 0
  deps.pending.append(jobId, prompt, origin(message), deps.botUserId)
  deps.onQueued?.()
  // One coalesced notice per run: only the first follow-up queued during this run is announced.
  if (first)
    await deps.publisher.publishInThread({
      channelId: message.channelId,
      threadTs: message.threadTs,
      text: presentInputQueued(),
    })
  return 'queued'
}

function origin(message: ThreadMessage) {
  if (message.inputId !== undefined) return { inputId: message.inputId }
  if (message.ts === undefined) return undefined
  const { teamId, channelId, threadTs, userId, ts } = message
  return { ...(teamId && { teamId }), channelId, threadTs, userId, messageTs: ts }
}
