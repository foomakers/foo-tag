import type {
  IntegrityStore,
  KeyOperation,
  OperationRow,
  OperationState,
  OperationStatus,
  SettledState,
  TransitionExtras,
} from '@learnn/shared'

export type {
  Operation,
  OperationRow,
  OperationState,
  OperationStatus,
  PlannedOperation,
  SettledState,
  AuditRecord,
  TransitionExtras,
} from '@learnn/shared'

/** Legal moves. `succeeded` is terminal; `uncertain`/`failed` re-enter only via an explicit retry. */
const TRANSITIONS: Record<OperationState, readonly OperationState[]> = {
  planned: ['in_flight'],
  in_flight: ['succeeded', 'uncertain', 'failed'],
  uncertain: ['succeeded', 'failed', 'in_flight'],
  failed: ['in_flight'],
  succeeded: [],
}

/** Append a terminal `operations` row; returns its id. No silent loss. */
export const recordOperation = (store: IntegrityStore, row: OperationRow): Promise<number> =>
  store.recordOperation(row)

/** Record an external write as `planned`, before the call. Returns its id. */
export const recordPlanned = (
  store: IntegrityStore,
  op: Parameters<IntegrityStore['recordPlanned']>[0],
): Promise<number> => store.recordPlanned(op)

export const getOperation = (store: IntegrityStore, id: number) => store.getOperation(id)

/**
 * Move `from → to` only while the row is still in `from` (compare-and-set), so concurrent
 * resolution settles once. Returns false when the row already left `from`; throws on an
 * illegal move or an unknown id.
 */
export async function transitionOperation(
  store: IntegrityStore,
  id: number,
  move: { from: OperationState; to: OperationState },
  extras: TransitionExtras = {},
): Promise<boolean> {
  if (!TRANSITIONS[move.from].includes(move.to))
    throw new Error(`illegal transition ${move.from} → ${move.to}`)
  return store.transitionOperation(id, move, extras)
}

async function move(
  store: IntegrityStore,
  id: number,
  to: OperationState,
  extras?: TransitionExtras,
): Promise<void> {
  const op = await store.getOperation(id)
  if (!op) throw new Error(`operation ${id} not found`)
  const from = op.state as OperationState
  if (!(from in TRANSITIONS) || !TRANSITIONS[from].includes(to))
    throw new Error(`illegal transition ${op.state} → ${to}`)
  if (!(await transitionOperation(store, id, { from, to }, extras)))
    throw new Error(`illegal transition ${op.state} → ${to}`)
}

export function markInFlight(
  store: IntegrityStore,
  id: number,
  extras?: TransitionExtras,
): Promise<void> {
  return move(store, id, 'in_flight', extras)
}

/** Settle an `in_flight` (or `uncertain`) operation. Default for an ambiguous outcome is `uncertain`. */
export function settle(
  store: IntegrityStore,
  id: number,
  to: SettledState,
  extras?: TransitionExtras,
): Promise<void> {
  return move(store, id, to, extras)
}

/** Append an operator audit record (who, when, what). */
export const appendAudit = (
  store: IntegrityStore,
  a: Parameters<IntegrityStore['appendAudit']>[0],
) => store.appendAudit(a)

export const listAudit = (store: IntegrityStore, operationId: number) =>
  store.listAudit(operationId)

/**
 * Open an operation's ledger target: with `detail`, a `started` row exists now and is settled
 * in place later; without it, one row is recorded at settlement. Returns the settle target
 * for the final status, to be applied by {@link IntegrityStore.settleKey}.
 */
export async function openOperation(
  store: IntegrityStore,
  meta: { runId: string; type: string; detail?: string },
): Promise<(status: 'verified' | 'failed') => KeyOperation> {
  const { runId, type, detail } = meta
  if (detail === undefined) return status => ({ kind: 'insert', row: { runId, type, status } })
  const id = await store.recordOperation({ runId, type, status: 'started', detail })
  return status => ({ kind: 'update', id, status })
}

/** Settle a previously recorded operation (e.g. an `uncertain` save) to its outcome. */
export const resolveOperation = (
  store: IntegrityStore,
  id: number,
  status: Exclude<OperationRow['status'], 'uncertain'>,
  detail?: string,
): Promise<void> => store.setOperationStatus(id, status, detail)

/** Write state of a run, as recovery needs it. `uncertain` counts as possibly-written. */
export interface RunOperations {
  readonly rows: readonly OperationRow[]
  readonly hasExternalWrite: boolean
  readonly uncertain: boolean
}

/**
 * Operations of a run. A claimed key still `started` (crash mid-write) is surfaced as an
 * `uncertain` row, since the write may have landed.
 */
export async function operationsForRun(
  store: IntegrityStore,
  runId: string,
): Promise<RunOperations> {
  const { recorded, startedKeys } = await store.runOperations(runId)
  const rows: OperationRow[] = [
    ...recorded
      .filter(row => row.status !== 'failed' && row.status !== 'planned')
      .map(row => ({
        runId: row.runId,
        type: row.type,
        status: toRowStatus(row.status),
        ...(row.detail === null ? {} : { detail: row.detail }),
      })),
    ...startedKeys.map(key => ({
      runId,
      type: 'unconfirmed',
      status: 'uncertain' as const,
      detail: key,
    })),
  ]
  return {
    rows,
    hasExternalWrite: rows.length > 0,
    uncertain: rows.some(row => row.status === 'uncertain'),
  }
}

/** Map a stored status to a run-recovery row status: a sent-but-unsettled write may have landed. */
const toRowStatus = (status: OperationStatus): OperationRow['status'] =>
  status === 'in_flight' || status === 'uncertain' || status === 'started'
    ? 'uncertain'
    : status === 'failed'
      ? 'failed'
      : 'verified'

/** After a restart no write is still running: an `in_flight` row may have landed → `uncertain`. */
export async function uncertainAfterRestart(store: IntegrityStore): Promise<number> {
  let moved = 0
  for (const id of await store.inFlightOperationIds())
    if (
      await transitionOperation(
        store,
        id,
        { from: 'in_flight', to: 'uncertain' },
        { detail: 'in flight at restart' },
      )
    )
      moved++
  return moved
}

/** Runs with a write still `uncertain`, oldest first. */
export const uncertainRunIds = (store: IntegrityStore): Promise<string[]> => store.uncertainRunIds()
