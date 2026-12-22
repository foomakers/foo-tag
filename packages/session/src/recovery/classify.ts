/** A recorded external write, as read over the integrity operations-query contract. */
export interface WriteRecord {
  readonly runId: string
  readonly type: string
  readonly status: string
  readonly detail?: string
}

/** Narrow seam over integrity's `operationsForRun` (no cross-table reads). */
export interface RecoveryDeps {
  operationsForRun(runId: string): Promise<RunWrites> | RunWrites
}

interface RunWrites {
  readonly rows: readonly WriteRecord[]
  readonly hasExternalWrite: boolean
}

export interface RunClassification {
  readonly decision: 'replay' | 'block'
  /** Writes already performed (committed or uncertain); empty on replay. */
  readonly writes: readonly WriteRecord[]
}

/** Per-run verdict: any committed/`uncertain` write blocks replay; none replays. */
export async function classifyRun(deps: RecoveryDeps, runId: string): Promise<RunClassification> {
  const { rows, hasExternalWrite } = await deps.operationsForRun(runId)
  if (!hasExternalWrite) return { decision: 'replay', writes: [] }
  return { decision: 'block', writes: rows }
}
