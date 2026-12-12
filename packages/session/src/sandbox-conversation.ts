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

import type { PilotActivity } from './metrics/activity.js'
import type { SessionTimings } from './metrics/latency.js'

export interface SandboxConversationDeps {
  /** The configured sandbox provider (e.g. `managed-agents`). */
  readonly provider: SandboxProvider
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
  startedMs: number,
): Promise<void> {
  let firstOutput = true
  let deliveryFailed = false
  for await (const event of deps.provider.events(jobId)) {
    if (event.type === 'started') deps.timings?.capture(jobId, 'ready', startedMs)
    if (event.type !== 'output' || deliveryFailed) continue
    try {
      await progress.append(event.text)
    } catch {
      // A rejected post may already be visible. Drain the session without posting again.
      deliveryFailed = true
      deps.logger.warn({ event: 'sandbox.progress.unavailable', jobId }, 'progress delivery failed')
      continue
    }
    if (firstOutput) deps.timings?.capture(jobId, 'progress', startedMs)
    firstOutput = false
  }
  await finishConversation(deps, jobId, deliveryFailed ? undefined : progress)
}

async function finishConversation(
  deps: SandboxConversationDeps,
  jobId: string,
  progress: CoalescedProgress | undefined,
): Promise<void> {
  const result = await deps.provider.result(jobId)
  if (result.status === 'completed') deps.activity?.completeJob(jobId)
  if (result.status === 'failed') {
    deps.logger.error({ event: 'sandbox.stream.interrupted', jobId }, 'sandbox stream interrupted')
    await progress?.note(presentStreamInterrupted())
  }
}

async function sendMessage(
  deps: SandboxConversationDeps,
  jobId: string,
  text: string,
): Promise<SendOutcome> {
  try {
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
  try {
    const startedMs = deps.requestedMs ?? deps.timings?.now() ?? Date.now()
    const job = await deps.provider.startJob(request)
    const done = streamToProgress(deps, job.jobId, progress, startedMs)
    return {
      ok: true,
      conversation: {
        jobId: job.jobId,
        send: (text: string) => sendMessage(deps, job.jobId, text),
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
