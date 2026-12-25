import { presentAnswer } from '@learnn/collaboration'
import type { ProposeMemory, ResumeOutcome, ResumeRequest } from '@learnn/execution'
import { replyThreadTs, type ChannelMessage, type RunCheckpoint } from '@learnn/shared'
import { jobKey, recordRunEnd, type ThreadSandboxes } from '@learnn/session'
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
  /** Where the sandbox of each thread is recorded. */
  sandboxes?: ThreadSandboxes | undefined
  /** Wall-clock cap on a whole run, across invocations. */
  maxRunMs: number
  marginMs?: number
  now?: () => number
}

type Continue = Extract<QueueMessage, { kind: 'continue' }>

const threadOf = (m: ChannelMessage) => jobKey({ ...m, threadTs: replyThreadTs(m) })

/** Under the line on the run's sandbox, when it has one. */
async function underNotice({ sandboxes }: ContinueDeps, m: ChannelMessage, cp: RunCheckpoint) {
  const sandbox = await sandboxes?.store.get(threadOf(m))
  const notice = sandbox?.sandboxId === cp.sessionId ? sandbox.notice : undefined
  return (text: string) => (notice ? `${notice}\n\n${text}` : text)
}

/** Replaces the run's progress message when there is one, else posts in the thread. */
async function reply(d: ContinueDeps, m: ChannelMessage, cp: RunCheckpoint, body: string) {
  const text = (await underNotice(d, m, cp))(body)
  const target = { channelId: m.channelId, threadTs: replyThreadTs(m) }
  if (
    cp.progressTs !== undefined &&
    (await d.chat.progress.update(target, cp.progressTs, text)) !== false
  )
    return
  await d.chat.publisher.publishInThread({ ...target, text })
}

/** The thread's next request continues the session of a completed run only. */
async function recordEnd(
  { sandboxes }: Pick<ContinueDeps, 'sandboxes'>,
  message: ChannelMessage,
  { sessionId }: RunCheckpoint,
  outcome?: ResumeOutcome,
): Promise<void> {
  if (!sandboxes) return
  const conversation = threadOf(message)
  const { cursor, output } = outcome ?? {}
  const ended = outcome?.status === 'completed' && {
    ...{ kept: cursor === undefined ? {} : { cursor }, output: output ?? '' },
  }
  await recordRunEnd(sandboxes, conversation, sessionId, ended || {})
}

/** A thread `stop` ends the run: its session is interrupted and the checkpoint goes. */
export async function stopCheckpointed(
  d: Pick<ContinueDeps, 'control' | 'resume' | 'sandboxes'>,
  message: ChannelMessage,
): Promise<void> {
  const conversation = conversationGroup(message)
  for (const cp of await d.control.checkpoints.forConversation(conversation)) {
    await d.resume.interrupt(message.channelId, cp.sessionId).catch(() => {})
    await recordEnd(d, message, cp)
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
    await checkpoints.put({ ...cp, posted: true })
  } else if (outcome.status === 'failed') await reply(d, m, cp, RUN_FAILED_TEXT)
  await recordEnd(d, m, cp, outcome)
  await checkpoints.delete(cp.conversation, cp.runId)
}

const withCursor = (o: ResumeOutcome) => ({
  ...(o.cursor !== undefined && { cursor: o.cursor }),
  answeredToolIds: o.answeredToolIds,
})

function resumeRequest(
  d: ContinueDeps,
  message: ChannelMessage,
  cp: RunCheckpoint,
  stream: { text: string; show: (text: string) => string },
): ResumeRequest {
  const proposeMemory = d.resume.proposeMemory(message)
  const target = { channelId: message.channelId, threadTs: replyThreadTs(message) }
  let live = cp.progressTs !== undefined
  return {
    sessionId: cp.sessionId,
    ...(cp.cursor !== undefined && { cursor: cp.cursor }),
    ...(cp.from !== undefined && { from: cp.from }),
    answeredToolIds: cp.answeredToolIds,
    ...(proposeMemory && { proposeMemory }),
    onOutput: async text => {
      stream.text += text
      if (live && cp.progressTs !== undefined)
        live =
          (await d.chat.progress.update(target, cp.progressTs, stream.show(stream.text))) !== false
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
  if (cp.posted) return d.control.checkpoints.delete(cp.conversation, cp.runId)
  const now = (d.now ?? Date.now)()
  if (now - cp.startedAt > d.maxRunMs) {
    await d.resume.interrupt(message.channelId, cp.sessionId).catch(() => {})
    await reply(d, message, cp, RUN_CAP_TEXT)
    await recordEnd(d, message, cp)
    return d.control.checkpoints.delete(cp.conversation, cp.runId)
  }
  d.control.begin({
    message,
    deadlineAt: now + remainingMs - (d.marginMs ?? DEADLINE_MARGIN_MS),
    resumed: cp,
  })
  const stream = { text: cp.progressText ?? '', show: await underNotice(d, message, cp) }
  const outcome = await d.resume.resume(message.channelId, resumeRequest(d, message, cp, stream))
  await settle(d, message, cp, { outcome, progressText: stream.text })
}
