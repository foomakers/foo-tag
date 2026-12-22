import { presentAnswer } from '@learnn/collaboration'
import type { ProposeMemory, ResumeOutcome, ResumeRequest } from '@learnn/execution'
import { replyThreadTs, type ChannelMessage, type RunCheckpoint } from '@learnn/shared'
import type { Chat } from '../chat.js'
import { DEADLINE_MARGIN_MS } from './deadline.js'
import { scheduleContinuation, type RunControl } from './continuation.js'
import { conversationGroup, type Queue, type QueueMessage } from './queue.js'

export const RUN_CAP_TEXT = 'This run exceeded its maximum duration and was stopped.'
export const RUN_FAILED_TEXT = "The run didn't complete. Please try again."
export const DEFAULT_MAX_RUN_MINUTES = 60

/** The managed-agents provider as the continuation sees it. */
export interface ResumeCore {
  resume(channelId: string, request: ResumeRequest): Promise<ResumeOutcome>
  interrupt(channelId: string, sessionId: string): Promise<void>
  proposeMemory(message: ChannelMessage): ProposeMemory | undefined
}

export interface ContinueDeps {
  control: RunControl
  queue: Queue
  resume: ResumeCore
  chat: Pick<Chat, 'publisher' | 'progress'>
  /** Wall-clock cap on a whole run, across invocations. */
  maxRunMs: number
  marginMs?: number
  now?: () => number
}

type Continue = Extract<QueueMessage, { kind: 'continue' }>

/** Replaces the run's progress message when there is one, else posts in the thread. */
async function reply(d: ContinueDeps, m: ChannelMessage, cp: RunCheckpoint, text: string) {
  const target = { channelId: m.channelId, threadTs: replyThreadTs(m) }
  if (
    cp.progressTs !== undefined &&
    (await d.chat.progress.update(target, cp.progressTs, text)) !== false
  )
    return
  await d.chat.publisher.publishInThread({ ...target, text })
}

/** A thread `stop` ends the run: its session is interrupted and the checkpoint goes. */
export async function stopCheckpointed(
  d: Pick<ContinueDeps, 'control' | 'resume'>,
  message: ChannelMessage,
): Promise<void> {
  const conversation = conversationGroup(message)
  for (const cp of await d.control.checkpoints.forConversation(conversation)) {
    await d.resume.interrupt(message.channelId, cp.sessionId).catch(() => {})
    await d.control.checkpoints.delete(conversation, cp.runId)
  }
}

async function settle(
  d: ContinueDeps,
  m: ChannelMessage,
  cp: RunCheckpoint,
  outcome: ResumeOutcome,
): Promise<void> {
  const { checkpoints } = d.control
  if (outcome.status === 'yielded') {
    await d.control.save({ sessionId: cp.sessionId, ...withCursor(outcome), yielded: true })
    if (d.control.yielded) await scheduleContinuation(d.queue, m, d.control.yielded)
    return
  }
  if (outcome.status === 'completed') {
    await reply(d, m, cp, presentAnswer(outcome.output))
    await checkpoints.put({ ...cp, posted: true })
  } else if (outcome.status === 'failed') await reply(d, m, cp, RUN_FAILED_TEXT)
  await checkpoints.delete(cp.conversation, cp.runId)
}

const withCursor = (o: ResumeOutcome) => ({
  ...(o.cursor !== undefined && { cursor: o.cursor }),
  answeredToolIds: o.answeredToolIds,
})

function resumeRequest(d: ContinueDeps, message: ChannelMessage, cp: RunCheckpoint): ResumeRequest {
  const proposeMemory = d.resume.proposeMemory(message)
  const target = { channelId: message.channelId, threadTs: replyThreadTs(message) }
  let preview = ''
  return {
    sessionId: cp.sessionId,
    ...(cp.cursor !== undefined && { cursor: cp.cursor }),
    answeredToolIds: cp.answeredToolIds,
    ...(proposeMemory && { proposeMemory }),
    onOutput: async text => {
      preview += text
      if (cp.progressTs !== undefined) await d.chat.progress.update(target, cp.progressTs, preview)
    },
    onCheckpoint: s => d.control.save({ sessionId: cp.sessionId, ...s, yielded: false }),
    shouldYield: () => d.control.shouldYield(),
    ...(d.control.pollMs !== undefined && { pollMs: d.control.pollMs }),
    ...(d.control.sleep && { sleep: d.control.sleep }),
  }
}

/**
 * A continuation invocation: resumes the run's session from the checkpoint, then yields again,
 * posts the result once, or reports the failure. No checkpoint (finished, stopped) is a no-op, as
 * is a stale redelivery (the run moved to a later continuation).
 */
export async function continueRun(
  d: ContinueDeps,
  q: Continue,
  remainingMs: number,
): Promise<void> {
  const { message } = q
  const cp = await d.control.checkpoints.get(conversationGroup(message), q.runId)
  if (!cp || cp.continuation !== q.n) return
  if (cp.posted) return d.control.checkpoints.delete(cp.conversation, cp.runId)
  const now = (d.now ?? Date.now)()
  if (now - cp.startedAt > d.maxRunMs) {
    await d.resume.interrupt(message.channelId, cp.sessionId).catch(() => {})
    await reply(d, message, cp, RUN_CAP_TEXT)
    return d.control.checkpoints.delete(cp.conversation, cp.runId)
  }
  d.control.begin({
    message,
    deadlineAt: now + remainingMs - (d.marginMs ?? DEADLINE_MARGIN_MS),
    resumed: cp,
  })
  const outcome = await d.resume.resume(message.channelId, resumeRequest(d, message, cp))
  await settle(d, message, cp, outcome)
}
