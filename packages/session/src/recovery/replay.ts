export interface RecoverableRun {
  readonly runId: string
  readonly jobId: string
  /** Original input ids: reused on replay so dedup keeps it idempotent. */
  readonly inputIds: readonly string[]
  /** Already carries a recovery block from an earlier boot. */
  readonly blocked?: boolean
}

/** Execution's public start-run contract. */
export interface ReplayDeps {
  startRun(run: {
    readonly runId: string
    readonly jobId: string
    readonly inputIds: readonly string[]
  }): Promise<void>
}

/** Restart a no-write run with its original input ids; never mints new ones. */
export async function replayRun(deps: ReplayDeps, run: RecoverableRun): Promise<void> {
  await deps.startRun({ runId: run.runId, jobId: run.jobId, inputIds: [...run.inputIds] })
}
