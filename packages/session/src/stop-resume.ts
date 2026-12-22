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
  /** This run has queued a follow-up, independently of inputs draining at startup. */
  readonly hasQueuedFollowUp?: boolean
  /** The sandbox provider job this thread runs; the target of a provider stop. */
  readonly jobId?: string
  /** Previous provider queue until its inputs move to the thread FIFO. */
  readonly legacyQueueId?: string
  /** Revoked or withheld, but the provider has yet to confirm close. */
  readonly stopPending?: boolean
  /** A `redo` run is cleared to start (maybe queued) but not registered yet: the job cannot be archived. */
  readonly runPending?: boolean
  /** Progressive number of the job in its conversation; absent means 1. `reopen` advances it. */
  readonly generation?: number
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
  if (job.blocks.includes('manual_stop') && !job.stopPending) {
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
  return { outcome: 'stopped', job: withManualStop(job, false) }
}

export function withManualStop(job: JobState, pending: boolean): JobState {
  return {
    ...job,
    stopPending: pending,
    activeRunId: pending ? job.activeRunId : null,
    blocks: job.blocks.includes('manual_stop') ? job.blocks : [...job.blocks, 'manual_stop'],
  }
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

/** Defer the stop confirmation until startup supplies the provider job id. */
export interface StartingRun {
  /** Discovery can be cancelled immediately, before the provider is contacted. */
  cancelDiscovery?: () => void
  /** A rejected open has no provider target, but still needs a block and confirmation. */
  stop?: (job: JobState | null) => Promise<void>
}
const starting = new WeakMap<object, Map<string, StartingRun>>()

export function beginStart(jobs: object | undefined, threadTs: string): StartingRun {
  const run: StartingRun = {}
  if (jobs === undefined) return run
  const map = starting.get(jobs) ?? new Map<string, StartingRun>()
  starting.set(jobs, map)
  map.set(threadTs, run)
  return run
}

export function endStart(jobs: object | undefined, threadTs: string, run: StartingRun): void {
  const map = jobs === undefined ? undefined : starting.get(jobs)
  if (map?.get(threadTs) === run) map.delete(threadTs)
}

export function startingRun(jobs: object, threadTs: string): StartingRun | undefined {
  return starting.get(jobs)?.get(threadTs)
}

function threadQueue() {
  const pending = new WeakMap<object, Map<string, Promise<unknown>>>()
  async function enqueue<T>(jobs: object, threadTs: string, apply: () => T | Promise<T>) {
    const queue = pending.get(jobs) ?? new Map<string, Promise<unknown>>()
    pending.set(jobs, queue)
    const previous = queue.get(threadTs) ?? Promise.resolve()
    const next = previous.then(apply, apply)
    queue.set(threadTs, next)
    try {
      return await next
    } finally {
      if (queue.get(threadTs) === next) queue.delete(threadTs)
    }
  }
  return { pending, enqueue }
}

// Keep replies in command order without making revocation wait for the channel.
const commands = threadQueue()
export const serializeCommand = commands.enqueue
export const serializeReply = threadQueue().enqueue

export function commandPending(jobs: object | undefined, threadTs: string): boolean {
  return jobs !== undefined && (commands.pending.get(jobs)?.has(threadTs) ?? false)
}

/** Recheck state even if a command failed. Never hold the queue for input. */
export async function waitForCommands(jobs: object | undefined, threadTs: string): Promise<void> {
  const queue = jobs && commands.pending.get(jobs)
  while (queue?.has(threadTs)) await queue.get(threadTs)?.catch(() => undefined)
}
