/**
 * Job lifecycle beyond stop/resume: `close` (archive), `reopen` (new generation)
 * and `redo` (stop → verified save → new run). `session` owns job/run/generation
 * state; stop (execution) and save (integrity) arrive as injected contracts.
 * "closed" is never reported before the save is verified.
 */
import {
  presentRedoStarted,
  presentRedoStopFailed,
  presentReopened,
  presentNotClosed,
  presentAlreadyClosed,
  presentCloseNeedsStop,
  presentClosed,
  presentIdleSandboxStopped,
  presentNoJob,
  presentSaveFailed,
} from '@learnn/collaboration'
import type { LifecycleCommand } from '@learnn/collaboration'
import { serializeCommand, type JobState } from './stop-resume.js'
import { jobKey } from './job-key.js'

export type SaveResult =
  | { readonly verified: true }
  | { readonly verified: false; readonly reason: string }

export interface SaveDeps {
  save(job: JobState): Promise<SaveResult>
}

export type ArchiveOutcome =
  | { readonly outcome: 'archived'; readonly job: JobState }
  | { readonly outcome: 'no_job' }
  | { readonly outcome: 'already_closed' }
  | { readonly outcome: 'run_active' }
  | { readonly outcome: 'save_failed'; readonly reason: string }

async function safeSave(deps: SaveDeps, job: JobState): Promise<SaveResult> {
  try {
    return await deps.save(job)
  } catch (error) {
    return { verified: false, reason: error instanceof Error ? error.message : String(error) }
  }
}

/** Archive a job only after a verified save. No active run may be left behind. */
export async function archiveJob(deps: SaveDeps, job: JobState | null): Promise<ArchiveOutcome> {
  if (job === null) return { outcome: 'no_job' }
  if (job.status === 'closed') return { outcome: 'already_closed' }
  if (job.activeRunId !== null || job.runPending) return { outcome: 'run_active' }
  const saved = await safeSave(deps, job)
  if (!saved.verified) return { outcome: 'save_failed', reason: saved.reason }
  return { outcome: 'archived', job: { ...job, status: 'closed', blocks: [], stopPending: false } }
}

export type ReopenOutcome =
  | { readonly outcome: 'reopened'; readonly job: JobState; readonly generation: number }
  | { readonly outcome: 'no_job' }
  | { readonly outcome: 'not_closed' }

/** Reopen a closed job as a new generation; the prior run is not mutated. */
export function reopenJob(job: JobState | null): ReopenOutcome {
  if (job === null) return { outcome: 'no_job' }
  if (job.status !== 'closed') return { outcome: 'not_closed' }
  const generation = (job.generation ?? 1) + 1
  return {
    outcome: 'reopened',
    generation,
    job: {
      ...job,
      status: 'done',
      generation,
      blocks: [],
      activeRunId: null,
      stopPending: false,
      queuedInputs: [],
    },
  }
}

export interface RedoDeps extends SaveDeps {
  /** Stops the active run (execution contract); true when it is confirmed stopped. */
  stop(): Promise<boolean>
  /** Starts the new run with the text as first input (empty = no input). */
  start(text: string): Promise<void>
}

export type RedoOutcome =
  | { readonly outcome: 'started' }
  | { readonly outcome: 'stop_failed' }
  | { readonly outcome: 'save_failed'; readonly reason: string }

/**
 * Stop and verified save complete before the new run starts, so there is never
 * more than one active run per job.
 */
export async function redoJob(
  deps: RedoDeps,
  job: JobState | null,
  text: string,
): Promise<RedoOutcome> {
  if (job !== null && job.activeRunId !== null && !(await deps.stop())) {
    return { outcome: 'stop_failed' }
  }
  if (job !== null) {
    const saved = await safeSave(deps, job)
    if (!saved.verified) return { outcome: 'save_failed', reason: saved.reason }
  }
  await deps.start(text)
  return { outcome: 'started' }
}

/** The per-thread job store `close` reads and archives into. */
export interface ArchiveStore {
  get(threadTs: string): JobState | null
  set(threadTs: string, job: JobState): void
}

/** Thread text for each archive outcome; "closed" appears only for a verified save. */
export function archiveReply(outcome: ArchiveOutcome): string {
  switch (outcome.outcome) {
    case 'archived':
      return presentClosed()
    case 'already_closed':
      return presentAlreadyClosed()
    case 'run_active':
      return presentCloseNeedsStop()
    case 'no_job':
      return presentNoJob()
    case 'save_failed':
      return presentSaveFailed('close', outcome.reason)
  }
}

/**
 * Valid `close` click (permission already rechecked): archive after a verified
 * save, else keep the job and workspace untouched and report why.
 */
export async function archiveThread(
  deps: SaveDeps & {
    jobs: ArchiveStore
    publish(text: string): Promise<void>
    /** Ends the sandbox that waits for the thread's next run; false when none waits. */
    endSandbox?(): Promise<boolean>
  },
  key: string,
): Promise<void> {
  const result = await serializeCommand(deps.jobs, key, async () => {
    const archived = await archiveJob(deps, deps.jobs.get(key))
    if (archived.outcome === 'archived') deps.jobs.set(key, archived.job)
    return archived
  })
  // Without a job here, another worker held it: its idle sandbox is left to end.
  const ends = result.outcome === 'archived' || result.outcome === 'no_job'
  const ended = ends && (await deps.endSandbox?.())
  await deps.publish(
    ended && result.outcome === 'no_job' ? presentIdleSandboxStopped() : archiveReply(result),
  )
}

/** The seams `redo`/`close`/`reopen` need beyond the job store: a verified save and the close button. */
export interface LifecycleDeps {
  /** Verified save of the job's output, read from the provider of the channel that owns it. */
  save(job: JobState, channelId: string): Promise<SaveResult>
  /** Posts the `close` confirmation button, bound to the job and the requester. */
  confirmClose(input: {
    teamId: string
    channelId: string
    threadTs: string
    jobId: string
    requesterId: string
  }): Promise<void>
}

export interface LifecycleCtx {
  readonly teamId: string
  readonly channelId: string
  readonly threadTs: string
  readonly requesterId: string
}

interface LifecycleRun {
  readonly jobs: ArchiveStore
  readonly lifecycle: LifecycleDeps
  /** Stops the active run through execution; true when confirmed stopped. */
  stop(job: JobState): Promise<boolean>
}

/** What to say in the thread (if anything) and whether the `redo` run must now start. */
export interface LifecycleResult {
  readonly reply?: string
  readonly startRun: boolean
}

const say = (reply: string | undefined): LifecycleResult => ({
  ...(reply !== undefined && { reply }),
  startRun: false,
})

function reopenReply(run: LifecycleRun, ctx: LifecycleCtx, job: JobState): string {
  const result = reopenJob(job)
  if (result.outcome !== 'reopened') return presentNotClosed()
  run.jobs.set(jobKey(ctx), result.job)
  return presentReopened(result.generation)
}

async function closeReply(
  run: LifecycleRun,
  ctx: LifecycleCtx,
  job: JobState,
): Promise<string | undefined> {
  if (job.activeRunId !== null || job.runPending) return presentCloseNeedsStop()
  const { teamId, channelId, threadTs, requesterId } = ctx
  await run.lifecycle.confirmClose({
    teamId,
    channelId,
    threadTs,
    jobId: job.jobId ?? threadTs,
    requesterId,
  })
  return undefined
}

async function redoResult(
  run: LifecycleRun,
  ctx: LifecycleCtx,
  job: JobState,
  text: string,
): Promise<LifecycleResult> {
  const result = await redoJob(
    {
      save: j => run.lifecycle.save(j, ctx.channelId),
      stop: () => run.stop(job),
      start: async () => {},
    },
    job,
    text,
  )
  if (result.outcome === 'stop_failed') return say(presentRedoStopFailed())
  if (result.outcome === 'save_failed') return say(presentSaveFailed('redo', result.reason))
  const key = jobKey(ctx)
  const current = run.jobs.get(key) ?? job
  run.jobs.set(key, {
    ...current,
    status: 'done',
    blocks: [],
    activeRunId: null,
    stopPending: false,
    runPending: true,
  })
  return { reply: presentRedoStarted(), startRun: true }
}

/** Commands that act on the thread's job; `close refusal` acts on its refusals instead. */
export type JobCommand = Exclude<LifecycleCommand, { kind: 'close-refusal' }>

/** Run one lifecycle command against the thread's job. Call under the thread's command lock. */
export async function runLifecycleCommand(
  run: LifecycleRun,
  command: JobCommand,
  ctx: LifecycleCtx,
): Promise<LifecycleResult> {
  const job = run.jobs.get(jobKey(ctx))
  if (job === null) return say(presentNoJob())
  if (command.kind === 'reopen') return say(reopenReply(run, ctx, job))
  if (job.status === 'closed') return say(presentAlreadyClosed())
  if (command.kind === 'close') return say(await closeReply(run, ctx, job))
  return redoResult(run, ctx, job, command.input)
}
