import type { Logger } from '@learnn/shared'
import type { SandboxProvider, SandboxResult, StartJobRequest } from '@learnn/execution'
import {
  CoalescedProgress,
  presentSessionNotReady,
  presentSessionOpenFailed,
  presentStreamInterrupted,
  type ProgressSink,
  type ProgressTarget,
} from '@learnn/collaboration'

export interface SandboxConversationDeps {
  /** The configured sandbox provider (e.g. `managed-agents`). */
  readonly provider: SandboxProvider | ((channelId: string) => SandboxProvider)
  /** The one coalesced progress message the agent's output renders into. */
  readonly progress: ProgressSink
  readonly publishCompleted?: (
    result: SandboxResult,
    target: ProgressTarget,
    progress: CoalescedProgress,
  ) => Promise<void>
  readonly logger: Logger
}

/** Outcome of posting a thread message to a session as a session event. */
export type SendOutcome = { readonly ok: true } | { readonly ok: false; readonly notice: string }

/** A live conversation with a sandbox session, bound to its thread. */
export interface SandboxConversation {
  readonly jobId: string
  /** Post a thread message to the session as a session event (AC-2). */
  send(text: string): Promise<SendOutcome>
  /** Resolves when the session is terminal and the thread message is final (AC-4). */
  readonly done: Promise<void>
}

/** Outcome of opening a conversation: a live handle, or a notice already posted. */
export type OpenOutcome =
  | { readonly ok: true; readonly conversation: SandboxConversation }
  | { readonly ok: false; readonly notice: string }

function detailOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/**
 * Stream the session's output into the one coalesced progress message (AC-2,
 * AC-3). Job state and budget stay in our service — status comes from the
 * session's own stream (AC-4); a dropped/failed session gets a clear notice.
 */
async function streamToProgress(
  deps: SandboxConversationDeps & { provider: SandboxProvider },
  target: ProgressTarget,
  jobId: string,
  progress: CoalescedProgress,
): Promise<void> {
  for await (const event of deps.provider.events(jobId)) {
    if (event.type === 'output') {
      await progress.append(event.text).catch(error => stopAfterDeliveryFailure(deps, jobId, error))
    }
  }
  const result = await deps.provider.result(jobId)
  if (result.status === 'failed') {
    deps.logger.error({ event: 'sandbox.stream.interrupted', jobId }, 'sandbox stream interrupted')
    await progress.note(presentStreamInterrupted())
  } else if (result.status === 'stopped') {
    await progress.note('Sandbox run stopped.')
  } else if (deps.publishCompleted) {
    await deps.publishCompleted(result, target, progress)
  } else {
    await progress.note('Sandbox session ended.')
  }
}

async function sendMessage(
  provider: SandboxProvider,
  jobId: string,
  text: string,
): Promise<SendOutcome> {
  try {
    await provider.sendInput(jobId, text)
    return { ok: true }
  } catch {
    return { ok: false, notice: presentSessionNotReady() }
  }
}

/**
 * Open a Managed Agents (or any configured provider) session for a request and
 * wire it to the thread: a session-open failure is surfaced in the thread and
 * the job does not silently hang (edge case); otherwise a live conversation is
 * returned whose `done` resolves when the session terminates cleanly.
 */
export async function openSandboxConversation(
  deps: SandboxConversationDeps,
  request: StartJobRequest,
  target: ProgressTarget,
  reaction?: Promise<void>,
): Promise<OpenOutcome> {
  const progress = new CoalescedProgress(deps.progress, target)
  const openFailed = async (error: unknown): Promise<OpenOutcome> => {
    const notice = presentSessionOpenFailed(detailOf(error))
    deps.logger.error({ event: 'sandbox.open.failed', repo: request.repo }, 'sandbox open failed')
    await reaction
    await progress.note(notice)
    return { ok: false, notice }
  }
  let provider: SandboxProvider
  try {
    provider =
      typeof deps.provider === 'function' ? deps.provider(request.channelId) : deps.provider
  } catch (error) {
    return openFailed(error)
  }
  // Start independently of Slack. Serialize the first stream edit behind the startup message.
  const [started, feedback] = await Promise.allSettled([
    provider.startJob(request),
    reaction?.then(() => progress.note('Starting sandbox session…')),
  ])
  if (started.status === 'rejected') {
    if (feedback.status === 'rejected') throw feedback.reason
    return openFailed(started.reason)
  }
  const { jobId } = started.value
  const live = { ...deps, provider }
  if (feedback.status === 'rejected') return stopAfterDeliveryFailure(live, jobId, feedback.reason)
  return {
    ok: true,
    conversation: {
      jobId,
      send: text => sendMessage(provider, jobId, text),
      done: streamToProgress(live, target, jobId, progress),
    },
  }
}

async function stopAfterDeliveryFailure(
  deps: { provider: SandboxProvider; logger: Logger },
  jobId: string,
  error: unknown,
): Promise<never> {
  try {
    await deps.provider.stop(jobId)
  } catch (stopError) {
    deps.logger.error(
      { event: 'sandbox.stop.failed', jobId, err: stopError },
      'sandbox stop failed',
    )
  }
  throw error
}
