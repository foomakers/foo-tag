import { presentAnswer, presentPatch, presentUncertainOperations } from '@learnn/collaboration'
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
    ...{
      kept: cursor === undefined ? {} : { cursor },
      output: output ?? '',
      status: 'completed' as const,
    },
  }
  await recordRunEnd(sandboxes, conversation, sessionId, ended || {})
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

// A worker can disappear after a tool answer, before the first handoff.
async function needsInterrupt(
  sandboxes: ThreadSandboxes | undefined,
  message: ChannelMessage,
  cp: RunCheckpoint,
) {
  if (cp.posted) return false
  if (cp.continuation) return true
  const sandbox = await sandboxes?.store.get(threadOf(message))
  return sandbox?.state === 'active' && sandbox.sandboxId === cp.sessionId
}

async function capture(
  { sandboxes }: Pick<ContinueDeps, 'sandboxes'>,
  message: ChannelMessage,
  { sessionId, oneShot }: RunCheckpoint,
  completed = false,
): Promise<boolean> {
  if (!sandboxes?.capture) return false
  const { teamId, channelId } = message
  const thread = { teamId, channelId, threadTs: replyThreadTs(message) }
  if (oneShot) await sandboxes.capture(thread, { sandboxId: sessionId, ...oneShot })
  else {
    // Older checkpoints did not carry oneShot for conversations without an environment.
    const sandbox = await sandboxes.store.get(threadOf(message))
    if (sandbox?.sandboxId !== sessionId || sandbox.state !== 'active') return false
    if (completed && sandbox.snapshot) return false
    await sandboxes.capture(thread, sandbox)
  }
  return true
}

async function interrupt(
  d: Pick<ContinueDeps, 'resume' | 'sandboxes' | 'chat' | 'control'>,
  message: ChannelMessage,
  cp: RunCheckpoint,
  captured: 'stopped' | 'capped',
) {
  if (cp.captured) return
  try {
    await d.resume.interrupt(message.channelId, cp.sessionId)
  } catch {
    await d.chat.publisher.publishInThread({
      channelId: message.channelId,
      threadTs: replyThreadTs(message),
      text: `Sandbox stop unconfirmed. ${presentPatch({ status: 'failed' })}`,
    })
    // Leave the checkpoint and active sandbox intact for FIFO redelivery.
    throw new Error('Managed Agents interrupt unconfirmed')
  }
  await capture(d, message, cp)
  await d.control.checkpoints.put({ ...cp, captured })
}

/** A thread `stop` ends the run: its session is interrupted and the checkpoint goes. */
export async function stopCheckpointed(
  d: Pick<ContinueDeps, 'control' | 'resume' | 'sandboxes' | 'chat'>,
  message: ChannelMessage,
): Promise<void> {
  const conversation = conversationGroup(message)
  const interrupted = new Set<string>()
  for (const cp of await d.control.checkpoints.forConversation(conversation)) {
    if (!interrupted.has(cp.sessionId) && (await needsInterrupt(d.sandboxes, message, cp))) {
      interrupted.add(cp.sessionId)
      await interrupt(d, message, cp, 'stopped')
      await recordEnd(d, message, cp)
    }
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
  const ended = {
    ...cp,
    ...withCursor(outcome),
    progressText: outcome.output,
    uncertain: outcome.uncertain ?? [],
  }
  if (await capture(d, m, cp, outcome.status === 'completed')) {
    await d.control.checkpoints.put({ ...ended, captured: outcome.status })
  }
  return finishRun(d, m, ended, outcome.status)
}

async function finishRun(
  d: ContinueDeps,
  m: ChannelMessage,
  cp: RunCheckpoint,
  status: NonNullable<RunCheckpoint['captured']>,
) {
  const { checkpoints } = d.control
  if (status === 'completed') {
    const output = cp.progressText ?? ''
    await reply(d, m, cp, presentAnswer(output))
    await checkpoints.put({ ...cp, posted: true })
    await recordEnd(d, m, cp, { ...cp, status, output })
  } else {
    if (status === 'failed') await reply(d, m, cp, RUN_FAILED_TEXT)
    if (status === 'capped') await reply(d, m, cp, RUN_CAP_TEXT)
    await recordEnd(d, m, cp)
  }
  await stateUncertain(d, m, cp)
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
  stream: { text: string; show: (text: string) => string },
): ResumeRequest {
  const proposeMemory = d.resume.proposeMemory(message)
  const target = { channelId: message.channelId, threadTs: replyThreadTs(message) }
  let live = cp.progressTs !== undefined
  return {
    sessionId: cp.sessionId,
    runId: cp.runId,
    ...requesterOf(message),
    ...(cp.cursor !== undefined && { cursor: cp.cursor }),
    ...(cp.from !== undefined && { from: cp.from }),
    answeredToolIds: cp.answeredToolIds,
    ...(cp.uncertain && { uncertain: cp.uncertain }),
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

/** The reply is durable even if the following sandbox write or deletion failed. */
async function finishPosted(d: ContinueDeps, message: ChannelMessage, cp: RunCheckpoint) {
  const sandbox = await d.sandboxes?.store.get(threadOf(message))
  if (
    sandbox?.state === 'active' &&
    cp.progressText !== undefined &&
    (!cp.cursor || sandbox.cursor !== cp.cursor)
  )
    await recordEnd(d, message, cp, { ...cp, status: 'completed', output: cp.progressText })
  await stateUncertain(d, message, cp)
  await d.control.checkpoints.delete(cp.conversation, cp.runId)
}

function stopReason(cancel: boolean, elapsedMs: number, maxRunMs: number) {
  if (cancel) return 'stopped'
  return elapsedMs > maxRunMs ? 'capped' : undefined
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
  cancel = false,
): Promise<void> {
  const { message } = q
  const cp = await d.control.checkpoints.get(conversationGroup(message), q.runId)
  if (!cp || cp.continuation !== q.n) return
  if (cp.posted) return finishPosted(d, message, cp)
  if (cp.captured) return finishRun(d, message, cp, cp.captured)
  const now = (d.now ?? Date.now)()
  const reason = stopReason(cancel, now - cp.startedAt, d.maxRunMs)
  if (reason) {
    await interrupt(d, message, cp, reason)
    return finishRun(d, message, cp, reason)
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
