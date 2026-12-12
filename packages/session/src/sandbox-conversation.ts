import type { Logger } from '@learnn/shared'
import type { SandboxProvider, StartJobRequest } from '@learnn/execution'
import {
  CoalescedProgress,
  presentSessionNotReady,
  presentSessionOpenFailed,
  presentStreamInterrupted,
  type ProgressSink,
  type ProgressTarget,
} from '@learnn/collaboration'
import type { JobStore } from './pipeline.js'
import { commandPending } from './stop-resume.js'
import { canStartRun, startSandboxRun, finishSandboxRun, type RunIssuer } from './sandbox-run.js'
export type { RunIssuer } from './sandbox-run.js'

export interface SandboxConversationDeps {
  /** The configured sandbox provider (e.g. `managed-agents`). */
  readonly provider: SandboxProvider
  /** The one coalesced progress message the agent's output renders into. */
  readonly progress: ProgressSink
  readonly logger: Logger
  /** Per-thread job state; a started job registers an open JobState here. */
  readonly jobs?: JobStore
  /** Issues the started run's capability so a later `stop` can revoke it. */
  readonly execution?: RunIssuer
}

/** Outcome of posting a thread message to a session as a session event. */
export type SendOutcome = { readonly ok: true } | { readonly ok: false; readonly notice: string }

/** A live conversation with a sandbox session, bound to its thread. */
export interface SandboxConversation {
  /** Current session id, renewed on the first input after resume. */
  readonly jobId: string
  /** Post a thread message to the session as a session event (AC-2). */
  send(text: string): Promise<SendOutcome>
  /** Resolves when the current run is terminal and the thread message is final (AC-4). */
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
  deps: SandboxConversationDeps,
  jobId: string,
  progress: CoalescedProgress,
): Promise<void> {
  for await (const event of deps.provider.events(jobId)) {
    if (event.type === 'output') await progress.append(event.text)
  }
  const result = await deps.provider.result(jobId)
  if (result.status === 'failed') {
    deps.logger.error({ event: 'sandbox.stream.interrupted', jobId }, 'sandbox stream interrupted')
    await progress.note(presentStreamInterrupted())
  }
}

/** A terminal or replaced handle must never send to another session. */
function canSend(deps: SandboxConversationDeps, threadTs: string, jobId: string): boolean {
  if (!deps.jobs) return true
  const job = deps.jobs.get(threadTs)
  return (
    job?.jobId === jobId &&
    job.status === 'open' &&
    job.activeRunId !== null &&
    !job.blocks.length &&
    !commandPending(deps.jobs, threadTs)
  )
}

/** A handle follows the current run. Each stream still finishes against its own provider id. */
async function openHandle(
  deps: SandboxConversationDeps,
  request: StartJobRequest,
  target: ProgressTarget,
): Promise<SandboxConversation> {
  const { threadTs } = target
  const ctx = { ...deps, threadTs }
  const start = async () => {
    const { jobId } = await startSandboxRun(deps.provider, request, ctx)
    const progress = new CoalescedProgress(deps.progress, target)
    const done = streamToProgress(deps, jobId, progress).then(() => finishSandboxRun(ctx, jobId))
    return { jobId, done }
  }
  let live = await start()
  return {
    get jobId() {
      return live.jobId
    },
    get done() {
      return live.done
    },
    async send(text) {
      const job = deps.jobs?.get(threadTs)
      const unavailable = { ok: false, notice: presentSessionNotReady() } as const
      try {
        if (job?.jobId === live.jobId && job.status === 'open' && job.activeRunId === null) {
          if (!deps.execution || !canStartRun(ctx)) return unavailable
          live = await start()
        }
        if (!canSend(deps, threadTs, live.jobId)) return unavailable
        await deps.provider.sendInput(live.jobId, text)
        return { ok: true }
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
  target: ProgressTarget,
): Promise<OpenOutcome> {
  if (!canStartRun({ ...deps, threadTs: target.threadTs })) {
    const notice = presentSessionNotReady()
    await new CoalescedProgress(deps.progress, target).note(notice)
    return { ok: false, notice }
  }
  try {
    return { ok: true, conversation: await openHandle(deps, request, target) }
  } catch (error) {
    const notice = presentSessionOpenFailed(detailOf(error))
    deps.logger.error({ event: 'sandbox.open.failed', repo: request.repo }, 'sandbox open failed')
    await new CoalescedProgress(deps.progress, target).note(notice)
    return { ok: false, notice }
  }
}
