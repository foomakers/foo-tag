/**
 * `stop`/`resume` semantics on a job's blocks (session.md: Block set
 * `manual_stop, budget, policy, question, uncertain_operation`; one active run
 * per job). `session` owns block state:
 *  - `stop` revokes the run's capability/grants through `execution` (fail-closed,
 *    revoke-first), stops the active run, adds `manual_stop` and KEEPS queued
 *    inputs. Idempotent; a no-active-run stop just sets the block.
 *  - `resume` removes ONLY `manual_stop`; other blocks (budget/policy/…) are left
 *    untouched, so the job stays blocked if any remain. No-op when absent.
 */

/** The block set a job can carry (session.md Ubiquitous Language). */
export type Block = 'manual_stop' | 'budget' | 'policy' | 'question' | 'uncertain_operation'

/** Minimal job state for stop/resume. `activeRunId` is the run holding an issued
 * capability (set from run startup, so a stop during startup still revokes it);
 * `null` means no run and no capability. `status` terminal states refuse a stop. */
export interface JobState {
  readonly status: 'open' | 'done' | 'closed'
  readonly blocks: readonly Block[]
  readonly activeRunId: string | null
  readonly queuedInputs: readonly string[]
  /** The sandbox provider job this thread runs; the target of a provider stop. */
  readonly jobId?: string
}

/** The execution revoke operation (T-1), injected as a narrow contract dependency. */
export interface StopDeps {
  revoke(runId: string): Promise<{ readonly revoked: boolean; readonly reason?: string }>
}

export type StopOutcome = 'stopped' | 'already_stopped' | 'revoke_failed' | 'job_closed'

export interface StopResult {
  readonly outcome: StopOutcome
  readonly job: JobState
  /** Why revocation failed; present only on `revoke_failed`. */
  readonly reason?: string
}

export type ResumeOutcome = 'resumed' | 'resumed_still_blocked' | 'nothing_to_resume'

export interface ResumeResult {
  readonly outcome: ResumeOutcome
  readonly job: JobState
}

/**
 * Stop a job: revoke first (fail-closed), then stop the active run, add
 * `manual_stop` and preserve queued inputs. Idempotent; refuses a closed/done job.
 */
export async function stopJob(job: JobState, deps: StopDeps): Promise<StopResult> {
  if (job.status !== 'open') {
    return { outcome: 'job_closed', job }
  }
  if (job.blocks.includes('manual_stop')) {
    return { outcome: 'already_stopped', job }
  }
  if (job.activeRunId !== null) {
    const outcome = await deps.revoke(job.activeRunId)
    if (!outcome.revoked) {
      // Fail-closed: the stop is NOT acknowledged and no state changes.
      return outcome.reason === undefined
        ? { outcome: 'revoke_failed', job }
        : { outcome: 'revoke_failed', job, reason: outcome.reason }
    }
  }
  const stopped: JobState = {
    ...job,
    status: job.status,
    activeRunId: null,
    blocks: [...job.blocks, 'manual_stop'],
    queuedInputs: job.queuedInputs,
  }
  return { outcome: 'stopped', job: stopped }
}

/**
 * Resume a job: remove ONLY `manual_stop`. Other blocks remain (job stays
 * blocked). No-op when there is no `manual_stop`.
 */
export function resumeJob(job: JobState): ResumeResult {
  if (!job.blocks.includes('manual_stop')) {
    return { outcome: 'nothing_to_resume', job }
  }
  const remaining = job.blocks.filter(block => block !== 'manual_stop')
  const resumed: JobState = { ...job, blocks: remaining }
  return {
    outcome: remaining.length > 0 ? 'resumed_still_blocked' : 'resumed',
    job: resumed,
  }
}

/** A run being started: `stopped` is set when a `stop` arrives before startJob resolves. */
interface StartingRun {
  stopped: boolean
}
const starting = new WeakMap<object, Map<string, StartingRun>>()

/** Mark a thread's run as starting (no-op without a job store). */
export function beginStart(jobs: object | undefined, threadTs: string): StartingRun {
  const run: StartingRun = { stopped: false }
  if (jobs === undefined) return run
  const map = starting.get(jobs) ?? new Map<string, StartingRun>()
  starting.set(jobs, map)
  map.set(threadTs, run)
  return run
}

/** Clear the starting mark; true when a stop was received during startup. */
export function endStart(jobs: object | undefined, threadTs: string, run: StartingRun): boolean {
  const map = jobs === undefined ? undefined : starting.get(jobs)
  if (map?.get(threadTs) === run) map.delete(threadTs)
  return run.stopped
}

/** Stop a thread's still-starting run: `stopped` the first time, `already_stopped` after; null if none. */
export function stopStarting(jobs: object, threadTs: string): 'stopped' | 'already_stopped' | null {
  const run = starting.get(jobs)?.get(threadTs)
  if (run === undefined) return null
  if (run.stopped) return 'already_stopped'
  run.stopped = true
  return 'stopped'
}

/** Resume a thread's still-starting run that was stopped: true when its stop was cleared. */
export function resumeStarting(jobs: object, threadTs: string): boolean {
  const run = starting.get(jobs)?.get(threadTs)
  if (run === undefined || !run.stopped) return false
  run.stopped = false
  return true
}
