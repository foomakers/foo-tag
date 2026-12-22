import type { Readable, RunCounts, SessionReads } from '@learnn/shared'

export type { RunCounts }

/** Active (`running`) and `blocked` runs. Unavailable until the runs read-model exists. */
export function readRunCounts(reads: SessionReads): Promise<Readable<RunCounts>> {
  return reads.runCounts()
}

/** Total budget consumed (`runs.cost_usd`). Unavailable until budget tracking exists. */
export function readBudgetConsumption(reads: SessionReads): Promise<Readable<number>> {
  return reads.budgetConsumption()
}

/** Skill slots in use by the scheduler. A fresh migrated database has no active slots. */
export function readActiveSkillRuns(reads: SessionReads): Promise<Readable<number>> {
  return reads.activeSkillRuns()
}

/** Jobs waiting in the admission FIFO queue. Unavailable until the queue table exists. */
export function readQueuedJobs(
  reads: SessionReads,
  includeStarting = false,
): Promise<Readable<number>> {
  return reads.queuedJobs(includeStarting)
}
