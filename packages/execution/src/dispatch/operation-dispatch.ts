import { randomUUID } from 'node:crypto'
import { assertWriteOperation, type WriteConnector } from '@learnn/connectors'
import {
  getOperation,
  markInFlight,
  recordPlanned,
  settle,
  type OperationState,
} from '@learnn/integrity'
import { type Db } from '@learnn/storage-sqlite'

export interface OperationDispatchDeps {
  db: Db
  connector: WriteConnector
}

export interface DispatchResult {
  readonly id: number
  readonly state: OperationState
  readonly externalRef?: string
}

/** Drive an already-recorded operation: `→ in_flight` → connector `execute` → settle. */
export async function executeOperation(
  { db, connector }: OperationDispatchDeps,
  id: number,
): Promise<DispatchResult> {
  const op = getOperation(db, id)
  if (!op) throw new Error(`operation ${id} not found`)
  markInFlight(db, id)
  try {
    const { externalRef } = await connector.execute({
      op: op.type,
      input: op.input,
      plannedAt: op.plannedAt,
      ...(op.idempotencyKey ? { idempotencyKey: op.idempotencyKey } : {}),
    })
    settle(db, id, 'succeeded', { externalRef })
    return { id, state: 'succeeded', externalRef }
  } catch (error) {
    // Ambiguous outcomes default to `uncertain`: safe, it blocks replay.
    const state = connector.classifyError(error)
    settle(db, id, state, { detail: error instanceof Error ? error.message : String(error) })
    return { id, state }
  }
}

/**
 * Record `planned` (with a stable idempotency key) before any external call, then execute.
 * Unknown operations are rejected before a row exists; no write bypasses the operations table.
 */
export async function dispatchOperation(
  deps: OperationDispatchDeps,
  req: {
    runId: string
    op: string
    input: Record<string, unknown>
    idempotencyKey?: string
  },
): Promise<DispatchResult> {
  assertWriteOperation(deps.connector, req.op)
  const id = recordPlanned(deps.db, {
    runId: req.runId,
    type: req.op,
    input: req.input,
    idempotencyKey: req.idempotencyKey ?? randomUUID(),
  })
  return executeOperation(deps, id)
}
