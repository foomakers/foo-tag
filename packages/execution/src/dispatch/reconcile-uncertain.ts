import type { WriteConnector } from '@learnn/connectors'
import { readUncertainOperationList, reconcileOperation } from '@learnn/integrity'
import { type Db } from '@learnn/storage-sqlite'

/**
 * One reconcile pass: each `uncertain` op is queried (never re-executed) through its
 * connector; found → `succeeded`, absent → `failed`, unresolved or no connector → stays.
 */
export async function reconcileUncertain(
  db: Db,
  connectorFor: (operationType: string) => WriteConnector | undefined,
): Promise<{ settled: number; remaining: number }> {
  const list = readUncertainOperationList(db)
  let settled = 0
  for (const op of list.available ? list.value : []) {
    const connector = connectorFor(op.type)
    if (!connector) continue
    const state = await reconcileOperation(db, op.id, req => connector.reconcile(req))
    if (state !== 'uncertain') settled++
  }
  return { settled, remaining: (list.available ? list.value.length : 0) - settled }
}
