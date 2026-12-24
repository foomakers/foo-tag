import type {
  ConnectorCallRecord,
  IntegrityStore,
  OperationState,
  OperationStatus,
} from '@learnn/shared'
import { classifyWriteError } from '../write.js'
import { McpError, type McpToolResult } from './mcp-client.js'

export type WriteLedger = Pick<IntegrityStore, 'planCall' | 'transitionOperation'>

export interface GatewayOperation {
  id: number
  type: string
  keyed: boolean
  state: OperationStatus
}

export interface WriteReport {
  result: { ok: boolean; content: string; operation?: GatewayOperation }
  outcome: ConnectorCallRecord['outcome']
  /** The upstream failure, for revocation and logging. */
  error?: McpError
}

export interface WriteCall {
  ledger: WriteLedger
  runId: string
  callKey: string
  type: string
  input: Record<string, unknown>
  idempotent: boolean
  key: string
  send: () => Promise<McpToolResult>
  warn: (...entry: unknown[]) => void
}

const LIMIT = 16 * 1024
const MARK = '\n[truncated]'
const DROPPED = 'result dropped'
const UNKNOWN =
  'outcome unknown: the write may or may not have happened. Do not repeat the call; tell the operator it needs checking.'

export function truncate(text: string): string {
  const bytes = Buffer.from(text)
  if (bytes.length <= LIMIT) return text
  let end = LIMIT - MARK.length
  while (end > 0 && ((bytes[end] ?? 0) & 0xc0) === 0x80) end--
  return bytes.subarray(0, end).toString() + MARK
}

/** Only an explicit refusal proves "not written"; 401 and a JSON-RPC error are refusals. */
export const refused = (e: unknown): boolean =>
  e instanceof McpError
    ? e.rejected || e.kind === 'unauthorized' || classifyWriteError(e) === 'failed'
    : false

/** In flight → `to`; another process may have marked the row uncertain meanwhile. */
async function settle(ledger: WriteLedger, id: number, to: 'succeeded' | 'failed' | 'uncertain') {
  if (await ledger.transitionOperation(id, { from: 'in_flight', to })) return
  await ledger.transitionOperation(id, { from: 'uncertain', to })
}

async function sent(
  w: WriteCall,
): Promise<{ state: 'succeeded' | 'failed' | 'uncertain'; content?: string; error?: McpError }> {
  try {
    const { text, isError } = await w.send()
    const shown = text.includes(w.key) ? DROPPED : truncate(text)
    return isError ? { state: 'failed', content: shown } : { state: 'succeeded', content: shown }
  } catch (error) {
    if (!(error instanceof McpError)) return { state: 'uncertain' }
    return { state: refused(error) ? 'failed' : 'uncertain', error }
  }
}

const notSent = (content: string): WriteReport => ({
  result: { ok: false, content },
  outcome: 'not-sent',
})

/** What a repeat is told about the row it found: nothing is sent again. */
function recorded(state: OperationStatus): { ok: boolean; content: string } {
  if (state === 'succeeded')
    return { ok: true, content: 'already done: this call succeeded earlier' }
  if (state === 'failed')
    return { ok: false, content: 'this call failed earlier and was not applied' }
  return { ok: false, content: UNKNOWN }
}

type Op = (id: number, state: OperationStatus) => GatewayOperation
type Begun = { id: number } | { stop: WriteReport }
const ATTEMPTS = 5

const stopWith = (op: Op, id: number, state: OperationStatus): Begun => ({
  stop: {
    result: { ...recorded(state), operation: op(id, state) },
    outcome: 'not-sent',
  },
})

/** Acts on a row another call left: undefined means its state moved under us, plan again. */
async function claimFound(
  w: WriteCall,
  op: Op,
  row: { id: number; state: OperationStatus; runId: string },
): Promise<Begun | undefined> {
  const { id, state } = row
  const move = (from: OperationState, to: OperationState, detail?: string) =>
    w.ledger.transitionOperation(id, { from, to }, detail ? { detail } : undefined)
  if (state === 'in_flight')
    return (await move(state, 'uncertain')) ? stopWith(op, id, 'uncertain') : undefined
  if (state === 'uncertain' && w.idempotent)
    return (await move(state, 'in_flight')) ? { id } : stopWith(op, id, state)
  if (state !== 'planned') return stopWith(op, id, state)
  if (row.runId === w.runId) return (await move(state, 'in_flight')) ? { id } : undefined
  await move(state, 'failed', 'never sent')
  return undefined
}

/** Plans the row and moves it in flight; the report when the call must not be sent. */
async function begin(w: WriteCall, op: Op): Promise<Begun> {
  try {
    for (let attempt = 0; attempt < ATTEMPTS; attempt++) {
      const plan = await w.ledger.planCall({
        runId: w.runId,
        type: w.type,
        input: w.input,
        callKey: w.callKey,
        ...(w.idempotent && { idempotencyKey: w.callKey }),
      })
      const moved = plan.planned
        ? (await w.ledger.transitionOperation(plan.id, { from: 'planned', to: 'in_flight' })) && {
            id: plan.id,
          }
        : await claimFound(w, op, plan)
      if (moved) return moved
    }
    return { stop: notSent('the write was not sent: the record is contended') }
  } catch {
    return { stop: notSent('the write was not sent: the operations ledger is unavailable') }
  }
}

/** Ledger first, then upstream, then settle; the caller audits and handles revocation. */
export async function runWrite(w: WriteCall): Promise<WriteReport> {
  const op = (id: number, state: OperationStatus): GatewayOperation => ({
    id,
    type: w.type,
    keyed: w.idempotent,
    state,
  })
  const started = await begin(w, op)
  if (!('id' in started)) return started.stop
  const { id } = started
  const done = await sent(w)
  let state = done.state
  try {
    await settle(w.ledger, id, state)
  } catch {
    w.warn({ operationId: id }, 'write sent but not settled')
    state = 'uncertain'
  }
  const error = done.error && { error: done.error }
  const operation = op(id, state)
  if (state === 'uncertain')
    return { result: { ok: false, content: UNKNOWN, operation }, outcome: 'uncertain', ...error }
  const ok = state === 'succeeded'
  const content = done.content ?? 'the server refused the write'
  return { result: { ok, content, operation }, outcome: ok ? 'ok' : 'upstream-error', ...error }
}
