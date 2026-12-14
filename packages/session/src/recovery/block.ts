import type { WriteRecord } from './classify.js'
import type { RecoverableRun } from './replay.js'

export interface RecoveryBlock {
  readonly kind: 'uncertain_operation'
  readonly runId: string
  readonly jobId: string
  /** Writes already performed, for the operator to decide. */
  readonly writes: readonly WriteRecord[]
}

export interface BlockDeps {
  /** Persist the block against the run; awaits admin `unblock`. Must be idempotent per run. */
  persistBlock(block: RecoveryBlock): Promise<void> | void
}

/** Raise an `uncertain_operation` block carrying the writes list. No replay follows. */
export async function blockRun(
  deps: BlockDeps,
  run: RecoverableRun,
  writes: readonly WriteRecord[],
): Promise<RecoveryBlock> {
  const block: RecoveryBlock = {
    kind: 'uncertain_operation',
    runId: run.runId,
    jobId: run.jobId,
    writes,
  }
  await deps.persistBlock(block)
  return block
}
