import { presentAnswer, presentUncertainOperations } from '@learnn/collaboration'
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

/** Writes left uncertain are stated by code, after the run's own reply. */
async function stateUncertain(
  d: Pick<ContinueDeps, 'chat'>,
  m: ChannelMessage,
  { uncertain }: Pick<RunCheckpoint, 'uncertain'>,
): Promise<void> {
  if (!uncertain?.length) return
  await d.chat.publisher.publishInThread({
    channelId: m.channelId,
    threadTs: replyThreadTs(m),
    text: presentUncertainOperations(uncertain),
  })
}

/** A thread `stop` ends the run: its session is interrupted and the checkpoint goes. */
export async function stopCheckpointed(
  d: Pick<ContinueDeps, 'control' | 'resume' | 'chat'>,
  message: ChannelMessage,
): Promise<void> {
  const conversation = conversationGroup(message)
  for (const cp of await d.control.checkpoints.forConversation(conversation)) {
    await d.resume.interrupt(message.channelId, cp.sessionId).catch(() => {})
    // A run that never handed over states its own when it ends.
    if (cp.continuation) await stateUncertain(d, message, cp)
    await d.control.checkpoints.delete(conversation, cp.runId)
  }
}

async function settle(
  d: ContinueDeps,
  m: ChannelMessage,
  cp: RunCheckpoint,
  { outcome, progressText }: { outcome: ResumeOutcome; progressText: string },
): Promise<void> {
  const { checkpoints } = d.control
  if (outcome.status === 'yielded') {
    await d.control.save({
      sessionId: cp.sessionId,
      ...withCursor(outcome),
      progressText,
      yielded: true,
    })
    if (d.control.yielded) await scheduleContinuation(d.queue, m, d.control.yielded)
    return
  }
  if (outcome.status === 'completed') {
    await reply(d, m, cp, presentAnswer(outcome.output))
    await checkpoints.put({ ...cp, uncertain: outcome.uncertain ?? [], posted: true })
  } else if (outcome.status === 'failed') await reply(d, m, cp, RUN_FAILED_TEXT)
  await stateUncertain(d, m, outcome)
  await checkpoints.delete(cp.conversation, cp.runId)
}

const withCursor = (o: ResumeOutcome) => ({
  ...(o.cursor !== undefined && { cursor: o.cursor }),
  answeredToolIds: o.answeredToolIds,
  ...(o.uncertain && { uncertain: o.uncertain }),
})

/** Connector tools stay bound to the thread and the member who asked. */
function requesterOf(message: ChannelMessage): Pick<ResumeRequest, 'requester'> {
  const { teamId, channelId, userId } = message
  if (!userId) return {}
  return { requester: { teamId, channelId, threadTs: replyThreadTs(message), userId } }
}

function resumeRequest(
  d: ContinueDeps,
  message: ChannelMessage,
  cp: RunCheckpoint,
  stream: { text: string },
): ResumeRequest {
  const proposeMemory = d.resume.proposeMemory(message)
  const target = { channelId: message.channelId, threadTs: replyThreadTs(message) }
  let live = cp.progressTs !== undefined
  return {
    sessionId: cp.sessionId,
    ...requesterOf(message),
    ...(cp.cursor !== undefined && { cursor: cp.cursor }),
    answeredToolIds: cp.answeredToolIds,
    ...(cp.uncertain && { uncertain: cp.uncertain }),
    ...(proposeMemory && { proposeMemory }),
    onOutput: async text => {
      stream.text += text
      if (live && cp.progressTs !== undefined)
        live = (await d.chat.progress.update(target, cp.progressTs, stream.text)) !== false
    },
    onCheckpoint: s =>
      d.control.save({ sessionId: cp.sessionId, ...s, progressText: stream.text, yielded: false }),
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
  if (cp.posted) {
    await stateUncertain(d, message, cp)
    return d.control.checkpoints.delete(cp.conversation, cp.runId)
  }
  const now = (d.now ?? Date.now)()
  if (now - cp.startedAt > d.maxRunMs) {
    await d.resume.interrupt(message.channelId, cp.sessionId).catch(() => {})
    await reply(d, message, cp, RUN_CAP_TEXT)
    await stateUncertain(d, message, cp)
    return d.control.checkpoints.delete(cp.conversation, cp.runId)
  }
  d.control.begin({
    message,
    deadlineAt: now + remainingMs - (d.marginMs ?? DEADLINE_MARGIN_MS),
    resumed: cp,
  })
  const stream = { text: cp.progressText ?? '' }
  const outcome = await d.resume.resume(message.channelId, resumeRequest(d, message, cp, stream))
  await settle(d, message, cp, { outcome, progressText: stream.text })
}
