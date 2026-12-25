import { randomUUID } from 'node:crypto'
import { assertWriteOperation, type WriteConnector } from '@learnn/connectors'
import {
  getOperation,
  markInFlight,
  recordPlanned,
  settle,
  type OperationState,
} from '@learnn/integrity'
import type { IntegrityStore, TransitionExtras } from '@learnn/shared'

export interface OperationDispatchDeps {
  integrity: IntegrityStore
  connector: WriteConnector
}

export interface DispatchResult {
  readonly id: number
  readonly state: OperationState
  readonly externalRef?: string
}

/**
 * Drive an already-recorded operation: `→ in_flight` → connector `execute` → settle.
 * `audit` commits with the move to `in_flight`: if it cannot be written, nothing is sent.
 */
export async function executeOperation(
  { integrity: store, connector }: OperationDispatchDeps,
  id: number,
  audit?: TransitionExtras['audit'],
): Promise<DispatchResult> {
  const op = await getOperation(store, id)
  if (!op) throw new Error(`operation ${id} not found`)
  await markInFlight(store, id, audit && { audit })
  try {
    const { externalRef } = await connector.execute({
      op: op.type,
      input: op.input,
      plannedAt: op.plannedAt,
      ...(op.idempotencyKey ? { idempotencyKey: op.idempotencyKey } : {}),
    })
    await settle(store, id, 'succeeded', { externalRef })
    return { id, state: 'succeeded', externalRef }
  } catch (error) {
    // Ambiguous outcomes default to `uncertain`: safe, it blocks replay.
    const state = connector.classifyError(error)
    await settle(store, id, state, {
      detail: error instanceof Error ? error.message : String(error),
    })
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
  const id = await recordPlanned(deps.integrity, {
    runId: req.runId,
    type: req.op,
    input: req.input,
    idempotencyKey: req.idempotencyKey ?? randomUUID(),
  })
  return executeOperation(deps, id)
}
