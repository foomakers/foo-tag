import { blockRun, type BlockDeps, type RecoveryBlock } from './block.js'
import { classifyRun, type RecoveryDeps, type WriteRecord } from './classify.js'
import { replayRun, type RecoverableRun, type ReplayDeps } from './replay.js'

export interface RecoverOnStartupDeps extends RecoveryDeps, ReplayDeps, BlockDeps {
  /** 1. processes: re-attach/forget provider processes of the previous boot. */
  restoreProcesses(): Promise<void> | void
  /** 2. runs: persisted runs that were in flight, in deterministic order. */
  loadRuns(): Promise<readonly RecoverableRun[]> | readonly RecoverableRun[]
  /** 4. inputs: keep accepted inputs associated with their job (persist-before-ack). */
  preserveInputs(jobId: string, inputIds: readonly string[]): Promise<void> | void
  /** After recovery: tell the operator which writes were already done. */
  notifyBlocks(blocks: readonly RecoveryBlock[]): Promise<void> | void
  /** 5. scheduler: last, so no work is accepted before state is restored. */
  startScheduler(): Promise<void> | void
}

export interface RecoveryResult {
  readonly replayed: readonly string[]
  readonly blocked: readonly RecoveryBlock[]
  /** Runs left alone: a job keeps ONE active run across recovery. */
  readonly skipped: readonly string[]
}

/**
 * Startup recovery, fixed order: processes → runs → operations → inputs → scheduler.
 * Resumable: replay reuses input ids and an already-persisted block is not re-raised,
 * so a second boot after a crash mid-recovery reaches the same state. Any failure
 * propagates before the scheduler starts.
 */
export async function recoverOnStartup(deps: RecoverOnStartupDeps): Promise<RecoveryResult> {
  await deps.restoreProcesses()
  const runs = await deps.loadRuns()
  const replayed: string[] = []
  const blocked: RecoveryBlock[] = []
  const skipped: string[] = []
  const handledJobs = new Set<string>()
  const active: {
    run: RecoverableRun
    skip: boolean
    decision: string
    writes: readonly WriteRecord[]
  }[] = []
  for (const run of runs) {
    const skip = handledJobs.has(run.jobId)
    handledJobs.add(run.jobId)
    if (skip) skipped.push(run.runId)
    active.push({ run, skip, ...(await classifyRun(deps, run.runId)) })
  }
  for (const { run } of active) await deps.preserveInputs(run.jobId, run.inputIds)
  for (const { run, skip, decision, writes } of active) {
    // skipped runs are never replayed, but their writes must still be blocked/reported
    if (decision === 'block') {
      blocked.push(
        run.blocked
          ? { kind: 'uncertain_operation', runId: run.runId, jobId: run.jobId, writes }
          : await blockRun(deps, run, writes),
      )
    } else if (!skip) {
      await replayRun(deps, run)
      replayed.push(run.runId)
    }
  }
  if (blocked.length > 0) await deps.notifyBlocks(blocked)
  await deps.startScheduler()
  return { replayed, blocked, skipped }
}
