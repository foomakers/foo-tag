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

async function sendMessage(
  deps: SandboxConversationDeps,
  jobId: string,
  threadTs: string,
  text: string,
): Promise<SendOutcome> {
  try {
    const job = deps.jobs?.get(threadTs)
    if (job && (job.jobId !== jobId || job.blocks.length > 0)) {
      return { ok: false, notice: presentSessionNotReady() }
    }
    await deps.provider.sendInput(jobId, text)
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
): Promise<OpenOutcome> {
  const progress = new CoalescedProgress(deps.progress, target)
  const ctx = { ...deps, threadTs: target.threadTs }
  if (!canStartRun(ctx)) {
    const notice = presentSessionNotReady()
    await progress.note(notice)
    return { ok: false, notice }
  }
  try {
    const job = await startSandboxRun(deps.provider, request, ctx)
    const done = streamToProgress(deps, job.jobId, progress).then(() =>
      finishSandboxRun(ctx, job.jobId),
    )
    return {
      ok: true,
      conversation: {
        jobId: job.jobId,
        send: (text: string) => sendMessage(deps, job.jobId, target.threadTs, text),
        done,
      },
    }
  } catch (error) {
    const notice = presentSessionOpenFailed(detailOf(error))
    deps.logger.error({ event: 'sandbox.open.failed', repo: request.repo }, 'sandbox open failed')
    await progress.note(notice)
    return { ok: false, notice }
  }
}
