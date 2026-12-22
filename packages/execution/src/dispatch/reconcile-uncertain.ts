import type { WriteConnector } from '@learnn/connectors'
import { readUncertainOperationList, reconcileOperation } from '@learnn/integrity'
import type { IntegrityStore } from '@learnn/shared'

/**
 * One reconcile pass: each `uncertain` op is queried (never re-executed) through its
 * connector; found → `succeeded`, absent → `failed`, unresolved or no connector → stays.
 */
export async function reconcileUncertain(
  store: IntegrityStore,
  connectorFor: (operationType: string) => WriteConnector | undefined,
): Promise<{ settled: number; remaining: number }> {
  const list = await readUncertainOperationList(store)
  let settled = 0
  for (const op of list.available ? list.value : []) {
    const connector = connectorFor(op.type)
    if (!connector) continue
    const state = await reconcileOperation(store, op.id, req => connector.reconcile(req))
    if (state !== 'uncertain') settled++
  }
  return { settled, remaining: (list.available ? list.value.length : 0) - settled }
}
