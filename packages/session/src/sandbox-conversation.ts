import { sandboxProviderOf, type Logger, type SandboxProviderName } from '@learnn/shared'
import {
  PromptDeliveryUnknownError,
  ProviderConstructionError,
  type Restored,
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
  presentUncertainOperations,
  type PendingInputs,
  type ProgressSink,
  type ProgressTarget,
} from '@learnn/collaboration'
import type { BudgetBlock } from './budget/index.js'
import type { PilotActivity } from './metrics/activity.js'
import type { SessionTimings } from './metrics/latency.js'
import type { JobStore } from './pipeline.js'
import type { OpenSandbox } from './thread-sandbox.js'
import { jobKey, type JobConversation } from './job-key.js'
import {
  canStartRun,
  finishSandboxRun,
  startSandboxRun,
  watchSandboxRun,
  sendRunInput,
  uncertainWrites,
  type RunIssuer,
} from './sandbox-run.js'
export type { RunIssuer } from './sandbox-run.js'

export interface SandboxConversationDeps {
  /** The sandbox provider; a function gets the environment's, or none for the configured one. */
  readonly provider:
    | SandboxProvider
    | ((channelId: string, name?: SandboxProviderName) => SandboxProvider)
  readonly checkBudget?: (
    provider: SandboxProvider,
  ) => BudgetBlock | undefined | Promise<BudgetBlock | undefined>
  readonly publishCompleted?: (
    result: SandboxResult,
    target: ProgressTarget,
    progress: CoalescedProgress,
  ) => Promise<void>
  /** The one coalesced progress message the agent's output renders into. */
  readonly progress: ProgressSink
  readonly logger: Logger
  /** Per-thread job state; a started job registers an open JobState here. */
  readonly jobs?: JobStore
  readonly pending?: PendingInputs
  /** Issues the started run's capability so a later `stop` can revoke it. */
  readonly execution?: RunIssuer
  /** Chooses the sandbox of the run; absent ⇒ a new one that ends with it. */
  readonly open?: OpenSandbox
  /** The line on its sandbox that the progress message of the run keeps on top. */
  readonly notice?: () => string | undefined
  readonly requestedMs?: number
  readonly timings?: SessionTimings
  readonly activity?: PilotActivity
}

/** Outcome of posting a thread message to a session as a session event. */
export type SendOutcome = { readonly ok: true } | { readonly ok: false; readonly notice: string }

/** A live conversation with a sandbox session, bound to its thread. */
export interface SandboxConversation {
  /** Current session id, renewed on the first input after resume. */
  readonly jobId: string
  /** Post a thread message to the session as a session event (AC-2). */
  send(text: string): Promise<SendOutcome>
  /** Resolves when the session is terminal and the thread message is final (AC-4). */
  readonly done: Promise<void>
  /** The same, with the run's result. */
  readonly ended: Promise<SandboxResult>
  /** Where the run works, for a thread whose sandbox is kept. */
  readonly restored?: Restored | undefined
}

/** Outcome of opening a conversation: a live handle, or a notice already posted. */
export type OpenOutcome =
  | { readonly ok: true; readonly conversation: SandboxConversation }
  | { readonly ok: false; readonly notice: string }

/** The session opened, but startup could not deliver its queued inputs. */
class StartupFailed extends Error {}

/** Channel feedback failed: not a sandbox failure, so it is rethrown unchanged. */
class FeedbackFailed {
  constructor(readonly reason: unknown) {}
}

const CAPTURE_PENDING_NOTICE =
  'The sandbox ended, but saving or notifying its patch could not be confirmed. Retry stop; an uncertain notification will not be replayed automatically.'

function startupNotice(error: unknown): string {
  if (error instanceof PromptDeliveryUnknownError) {
    return "I couldn't confirm prompt delivery. The sandbox may still be running. Please avoid duplicate requests."
  }
  if (error instanceof StartupFailed) {
    return presentSessionOpenFailed('queued inputs could not be delivered')
  }
  // Only service-owned messages are safe for the thread.
  if (error instanceof ProviderConstructionError && error.provider === 'docker-pi') {
    return presentSessionOpenFailed('docker-pi is unavailable')
  }
  return knownStartupNotice(error) ?? presentSessionOpenFailed('the sandbox is unavailable')
}

function knownStartupNotice(error: unknown): string | undefined {
  if (!(error instanceof Error)) return
  switch (error.message) {
    case 'Patch expired':
      return 'This patch has expired.'
    case 'Sandbox stop unconfirmed':
      return CAPTURE_PENDING_NOTICE
    case 'Repository revision unavailable':
      return presentSessionOpenFailed('Repository revision unavailable')
    default:
      return undefined
  }
}

/**
 * Stream the session's output into the one coalesced progress message (AC-2,
 * AC-3). Job state and budget stay in our service — status comes from the
 * session's own stream (AC-4); a dropped/failed session gets a clear notice.
 */
async function streamToProgress(
  deps: SandboxConversationDeps & { provider: SandboxProvider },
  jobId: string,
  progress: CoalescedProgress,
  target: JobConversation,
): Promise<SandboxResult> {
  let output = ''
  const notice = deps.notice?.()
  if (notice) await progress.leadWith(notice)
  const metrics = { startedMs: requestStart(deps), timings: deps.timings, activity: deps.activity }
  const ctx = { ...deps, ...target, metrics }
  const result = await watchSandboxRun(deps.provider, ctx, jobId, async text => {
    if (text === '') return
    output += text
    // Both channel fields keep the tail when they truncate long previews.
    await progress.replace(`${output}\n\nProvisional output.`)
  })
  if (result.patchCapturePending) {
    // The warning itself must not prevent the caller recording the recoverable capture.
    await progress
      .note(CAPTURE_PENDING_NOTICE)
      .catch(() =>
        deps.logger.warn(
          { event: 'sandbox.capture.notice.failed', jobId },
          'capture warning delivery failed',
        ),
      )
  } else if (result.status === 'failed') {
    deps.logger.error({ event: 'sandbox.stream.interrupted', jobId }, 'sandbox stream interrupted')
    await progress.note(presentStreamInterrupted())
  } else if (result.status === 'stopped') {
    await progress.note('Sandbox run stopped.')
  } else if (deps.publishCompleted) {
    const { channelId, threadTs } = target
    await deps.publishCompleted(result, { channelId, threadTs }, progress)
  }
  return result
}

function requestStart(deps: SandboxConversationDeps): number {
  return deps.requestedMs ?? deps.timings?.now() ?? Date.now()
}

function resolveProvider(
  source: SandboxConversationDeps['provider'],
  { channelId, snapshot }: StartJobRequest,
) {
  if (typeof source !== 'function') return source
  return source(channelId, snapshot && sandboxProviderOf[snapshot.agent])
}

type Bound = SandboxConversationDeps & { provider: SandboxProvider }

/** What every run of one conversation shares. */
interface Opening {
  deps: Bound
  request: StartJobRequest
  progress: CoalescedProgress
  target: JobConversation
}

/** Posted on its own: the progress message may be gone, or hold the agent's text. */
async function stateUncertain({ deps, target }: Opening, jobId: string): Promise<void> {
  const uncertain = await uncertainWrites(deps.provider, jobId)
  if (!uncertain) return
  const { channelId, threadTs } = target
  try {
    await deps.progress.open({ channelId, threadTs }, presentUncertainOperations(uncertain))
  } catch (err) {
    deps.logger.error({ jobId, uncertain, err }, 'uncertain writes not stated in the thread')
  }
}

/** One provider run for the thread: its session, its progress stream and whether startup failed. */
async function startStream(opening: Opening, feedback?: Promise<unknown>) {
  const { deps, request, progress, target } = opening
  const { provider } = deps
  const [run, shown] = await Promise.allSettled([
    startSandboxRun(provider, request, { ...deps, ...target }),
    feedback,
  ])
  if (run.status === 'rejected') throw run.reason
  if ('error' in run.value) {
    if (shown.status === 'rejected') throw new FeedbackFailed(shown.reason)
    throw run.value.error
  }
  const { jobId, restored } = run.value
  if (shown.status === 'rejected') {
    await stopAfterProgressFailure(deps, target, jobId)
    throw new FeedbackFailed(shown.reason)
  }
  const anchor = feedback ? progress : undefined
  const stopAfterFailure = async (error: unknown): Promise<never> => {
    await stopAfterProgressFailure(deps, target, jobId, anchor)
    throw error
  }
  const ended = streamToProgress(deps, jobId, progress, target)
    .catch(stopAfterFailure)
    .finally(() => stateUncertain(opening, jobId))
  return { jobId, ended, restored, failed: run.value.status === 'failed' }
}

/** A handle follows the current run. Each stream still finishes against its own provider id. */
function liveConversation(
  opening: Opening,
  first: Awaited<ReturnType<typeof startStream>>,
): SandboxConversation {
  const { deps, target } = opening
  const ctx = { ...deps, ...target }
  const key = jobKey(target)
  let live = first
  const idle = () => {
    const job = deps.jobs?.get(key)
    return job?.jobId === live.jobId && job.status === 'open' && job.activeRunId === null
  }
  return {
    get jobId() {
      return live.jobId
    },
    get done() {
      return live.ended.then(() => undefined)
    },
    get ended() {
      return live.ended
    },
    get restored() {
      return live.restored
    },
    async send(text) {
      const unavailable = { ok: false, notice: presentSessionNotReady() } as const
      try {
        if (idle() && (!deps.execution || !canStartRun(ctx))) return unavailable
        if (idle()) {
          live = await startStream(opening)
          if (live.failed) return unavailable
        }
        const sent = await sendRunInput(deps.provider, ctx, live.jobId, text)
        return sent ? { ok: true } : unavailable
      } catch {
        return unavailable
      }
    },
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
  target: JobConversation,
  beforeFeedback?: Promise<void>,
): Promise<OpenOutcome> {
  const { channelId, threadTs } = target
  const progress = new CoalescedProgress(deps.progress, { channelId, threadTs })
  const notify = async (notice: string): Promise<OpenOutcome> => {
    await beforeFeedback
    await progress.note(notice)
    return { ok: false, notice }
  }
  const openFailed = (reason: unknown) => {
    deps.logger.error({ event: 'sandbox.open.failed', repo: request.repo }, 'sandbox open failed')
    // A close that failed leaves the session possibly running: only `stop` can retry it.
    return deps.jobs?.get(jobKey(target))?.stopPending
      ? notify('The session may still be running. Retry `stop` before resuming.')
      : notify(startupNotice(reason))
  }
  if (!canStartRun({ ...deps, ...target })) return notify(presentSessionNotReady())
  let provider: SandboxProvider
  try {
    provider = resolveProvider(deps.provider, request)
  } catch (error) {
    return openFailed(error)
  }
  const block = await deps.checkBudget?.(provider)
  if (block) return notify(presentBudgetBlock(block))
  const opening = { deps: { ...deps, provider }, request, progress, target }
  try {
    const feedback = beforeFeedback?.then(() => progress.note('Starting sandbox session…'))
    const first = await startStream(opening, feedback)
    if (first.failed) throw new StartupFailed()
    return { ok: true, conversation: liveConversation(opening, first) }
  } catch (error) {
    if (error instanceof FeedbackFailed) throw error.reason
    return openFailed(error)
  }
}

async function stopAfterProgressFailure(
  deps: Bound,
  target: JobConversation,
  jobId: string,
  progress?: CoalescedProgress,
): Promise<void> {
  const { provider, logger } = deps
  let stopped = true
  try {
    await provider.stop(jobId)
  } catch {
    stopped = false
    logger.error({ jobId }, 'could not stop sandbox after progress failure')
  }
  // Release the thread: a closed run frees it, an unclosed one stays stoppable.
  await finishSandboxRun({ ...deps, ...target }, jobId, stopped ? undefined : provider).catch(
    () => undefined,
  )
  // Only attempt a terminal edit if the startup post succeeded. Never retry a post.
  try {
    // A rejected edit may have left an undelivered completion receipt in the buffer.
    await progress?.replace('Sandbox progress was interrupted.')
  } catch {
    logger.warn({ jobId }, 'could not deliver progress interruption notice')
  }
}
