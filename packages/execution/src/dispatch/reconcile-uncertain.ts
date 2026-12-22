import type { WriteConnector } from '@learnn/connectors'
import { readUncertainOperationList, reconcileOperation } from '@learnn/integrity'
import { integrityStore, type Db } from '@learnn/storage-sqlite'

/**
 * One reconcile pass: each `uncertain` op is queried (never re-executed) through its
 * connector; found → `succeeded`, absent → `failed`, unresolved or no connector → stays.
 */
export async function reconcileUncertain(
  db: Db,
  connectorFor: (operationType: string) => WriteConnector | undefined,
): Promise<{ settled: number; remaining: number }> {
  const store = integrityStore(db)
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
