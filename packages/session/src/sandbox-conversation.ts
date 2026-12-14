import type { Logger } from '@learnn/shared'
import {
  PromptDeliveryUnknownError,
  ProviderConstructionError,
  type SandboxProvider,
  type SandboxResult,
  type StartJobRequest,
} from '@learnn/execution'
import {
  CoalescedProgress,
  presentBudgetBlock,
  presentSessionNotReady,
  presentSessionOpenFailed,
  presentStreamInterrupted,
  type ProgressSink,
  type ProgressTarget,
} from '@learnn/collaboration'
import type { BudgetBlock } from './budget/index.js'
import type { PilotActivity } from './metrics/activity.js'
import type { SessionTimings } from './metrics/latency.js'

export interface SandboxConversationDeps {
  /** The configured sandbox provider (e.g. `managed-agents`). */
  readonly provider: SandboxProvider | ((channelId: string) => SandboxProvider)
  readonly checkBudget?: (provider: SandboxProvider) => BudgetBlock | undefined
  readonly publishCompleted?: (
    result: SandboxResult,
    target: ProgressTarget,
    progress: CoalescedProgress,
  ) => Promise<void>
  /** The one coalesced progress message the agent's output renders into. */
  readonly progress: ProgressSink
  readonly logger: Logger
  readonly requestedMs?: number
  readonly timings?: SessionTimings
  readonly activity?: PilotActivity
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

function startupNotice(error: unknown): string {
  if (error instanceof PromptDeliveryUnknownError) {
    return "I couldn't confirm prompt delivery. The sandbox may still be running. Please avoid duplicate requests."
  }
  // Only service-owned messages are safe for the thread.
  if (error instanceof ProviderConstructionError && error.provider === 'docker-pi') {
    return presentSessionOpenFailed('docker-pi is unavailable')
  }
  if (error instanceof Error && error.message === 'Repository revision unavailable') {
    return presentSessionOpenFailed('Repository revision unavailable')
  }
  return presentSessionOpenFailed('the sandbox is unavailable')
}

/**
 * Stream the session's output into the one coalesced progress message (AC-2,
 * AC-3). Job state and budget stay in our service — status comes from the
 * session's own stream (AC-4); a dropped/failed session gets a clear notice.
 */
async function streamToProgress(
  deps: SandboxConversationDeps & { provider: SandboxProvider; startedMs: number },
  jobId: string,
  progress: CoalescedProgress,
  target: ProgressTarget,
): Promise<void> {
  let output = ''
  let firstOutput = true
  for await (const event of deps.provider.events(jobId)) {
    if (event.type === 'started') deps.timings?.capture(jobId, 'ready', deps.startedMs)
    if (event.type !== 'output' || event.text === '') continue
    output += event.text
    // Both Slack fields keep the tail when they truncate long previews.
    await progress.replace(`${output}\n\nProvisional output.`)
    if (firstOutput) deps.timings?.capture(jobId, 'progress', deps.startedMs)
    firstOutput = false
  }
  await finishStream(deps, jobId, progress, target)
}

async function finishStream(
  deps: SandboxConversationDeps & { provider: SandboxProvider },
  jobId: string,
  progress: CoalescedProgress,
  target: ProgressTarget,
): Promise<void> {
  const result = await deps.provider.result(jobId)
  if (result.status === 'completed') deps.activity?.completeJob(jobId)
  if (result.status === 'failed') {
    deps.logger.error({ event: 'sandbox.stream.interrupted', jobId }, 'sandbox stream interrupted')
    await progress.note(presentStreamInterrupted())
  } else if (result.status === 'stopped') {
    await progress.note('Sandbox run stopped.')
  } else if (deps.publishCompleted) {
    await deps.publishCompleted(result, target, progress)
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

function requestStart(deps: SandboxConversationDeps): number {
  return deps.requestedMs ?? deps.timings?.now() ?? Date.now()
}

function resolveProvider(source: SandboxConversationDeps['provider'], channelId: string) {
  return typeof source === 'function' ? source(channelId) : source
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
  beforeFeedback?: Promise<void>,
): Promise<OpenOutcome> {
  const progress = new CoalescedProgress(deps.progress, target)
  const notify = async (notice: string): Promise<OpenOutcome> => {
    await beforeFeedback
    await progress.note(notice)
    return { ok: false, notice }
  }
  const openFailed = (reason: unknown) => {
    deps.logger.error({ event: 'sandbox.open.failed', repo: request.repo }, 'sandbox open failed')
    return notify(startupNotice(reason))
  }
  let provider: SandboxProvider
  try {
    provider = resolveProvider(deps.provider, request.channelId)
  } catch (error) {
    return openFailed(error)
  }
  const startedMs = requestStart(deps)
  const block = deps.checkBudget?.(provider)
  if (block) return notify(presentBudgetBlock(block))
  const [job, feedback] = await Promise.allSettled([
    provider.startJob(request),
    beforeFeedback?.then(() => progress.note('Starting sandbox session…')),
  ])
  if (job.status === 'rejected') {
    if (feedback.status === 'rejected') throw feedback.reason
    return openFailed(job.reason)
  }
  const { jobId } = job.value
  const anchor = beforeFeedback && feedback.status === 'fulfilled' ? progress : undefined
  const stopAfterFailure = async (error: unknown): Promise<never> => {
    await stopAfterProgressFailure(provider, jobId, deps.logger, anchor)
    throw error
  }
  if (feedback.status === 'rejected') return stopAfterFailure(feedback.reason)
  const stream = streamToProgress({ ...deps, provider, startedMs }, jobId, progress, target)
  return {
    ok: true,
    conversation: {
      jobId,
      send: text => sendMessage(provider, jobId, text),
      done: stream.catch(stopAfterFailure),
    },
  }
}

async function stopAfterProgressFailure(
  provider: SandboxProvider,
  jobId: string,
  logger: Logger,
  progress?: CoalescedProgress,
): Promise<void> {
  try {
    await provider.stop(jobId)
  } catch {
    logger.error({ jobId }, 'could not stop sandbox after progress failure')
  }
  // Only attempt a terminal edit if the startup post succeeded. Never retry a post.
  try {
    // A rejected edit may have left an undelivered completion receipt in the buffer.
    await progress?.replace('Sandbox progress was interrupted.')
  } catch {
    logger.warn({ jobId }, 'could not deliver progress interruption notice')
  }
}
