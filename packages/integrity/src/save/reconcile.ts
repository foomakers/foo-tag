import { getOperation, transitionOperation, type OperationStatus } from './operations.js'
import type { IntegrityStore } from '@learnn/shared'

export type ReconcileVerdict =
  | { readonly outcome: 'succeeded'; readonly externalRef: string }
  | { readonly outcome: 'failed' }
  | { readonly outcome: 'unresolved' }

/** Connector `reconcile` seam, structurally typed: integrity never imports connectors. */
export type Reconciler = (req: {
  op: string
  input: Record<string, unknown>
  idempotencyKey?: string
  plannedAt?: string
}) => Promise<ReconcileVerdict>

/**
 * Settle an `uncertain` operation from the external side. Queries only — never re-executes.
 * Idempotent: an already-settled operation is returned untouched, so a second pass (or a
 * crash mid-reconcile) reaches the same state. `unresolved`/error leaves it `uncertain`.
 */
export async function reconcileOperation(
  store: IntegrityStore,
  id: number,
  reconcile: Reconciler,
): Promise<OperationStatus> {
  const op = await getOperation(store, id)
  if (!op) throw new Error(`operation ${id} not found`)
  if (op.state !== 'uncertain') return op.state
  let verdict: ReconcileVerdict
  try {
    verdict = await reconcile({
      op: op.type,
      input: op.input,
      plannedAt: op.plannedAt,
      ...(op.idempotencyKey ? { idempotencyKey: op.idempotencyKey } : {}),
    })
  } catch {
    return 'uncertain'
  }
  if (verdict.outcome === 'unresolved') return 'uncertain'
  const to = verdict.outcome
  await transitionOperation(
    store,
    id,
    { from: 'uncertain', to },
    verdict.outcome === 'succeeded' ? { externalRef: verdict.externalRef } : {},
  )
  return (await getOperation(store, id))?.state ?? to
}
