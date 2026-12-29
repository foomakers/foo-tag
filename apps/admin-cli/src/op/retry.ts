import type { WriteConnector } from '@learnn/connectors'
import { executeOperation } from '@learnn/execution'
import { appendAudit, getOperation } from '@learnn/integrity'
import type { CommandResult } from '../check.js'
import type { IntegrityStore } from '@learnn/shared'

const refusalMessage = (
  id: number,
  op: { type: string; state: string },
  { unverifiable }: Pick<WriteConnector, 'unverifiable'>,
) =>
  op.state === 'uncertain'
    ? `operation ${id} cannot be retried safely (no proof the write is absent); retry could duplicate it. ${unverifiable ? `There is no lookup for ${op.type}: check by hand` : `Use: agent op ${id} link <external-ref>`}`
    : `operation ${id} cannot be retried: ${op.type} is not idempotent. It was not applied; ask for it again in chat`

function failureOf(id: number, error: unknown): [action: string, output: string] {
  const message = error instanceof Error ? error.message : String(error)
  // `markInFlight` lost the compare-and-set: someone else resolved it first.
  if (message.startsWith('illegal transition'))
    return ['retry-noop', `operation ${id} was resolved concurrently; nothing changed`]
  return ['retry-error', `operation ${id} retry failed: ${message}; check agent status`]
}

/**
 * `agent op <id> retry`: re-execute a `failed` or `uncertain` write on its stored idempotency
 * key, so a write that actually landed collapses to one effect. A write with no key is refused.
 * So is an uncertain one on a key-less target (Slack: lookup cannot prove absence): the operator
 * must `link` instead, when the target has a lookup. `retry-started` is audited before the call,
 * `retry` with the outcome after it.
 */
export async function retryOperation(
  store: IntegrityStore,
  connector: WriteConnector | undefined,
  req: { id: number; operatorId: string },
): Promise<CommandResult> {
  const { id, operatorId } = req
  const op = await getOperation(store, id)
  if (!op) return { code: 1, output: `operation ${id} not found` }
  const reject = async (action: string, output: string): Promise<CommandResult> => {
    await appendAudit(store, { operationId: id, actor: operatorId, action, detail: op.state })
    return { code: 1, output }
  }
  if (!['failed', 'uncertain'].includes(op.state))
    return reject('retry-noop', `operation ${id} is ${op.state}; nothing to retry`)
  if (!connector) return reject('retry-noconnector', `no connector configured for ${op.type}`)
  if (connector.keyMissing)
    return reject('retry-nokey', `Connector key is unavailable for ${op.type}`)
  if (!op.idempotencyKey || (op.state === 'uncertain' && connector.keyless))
    return reject('retry-rejected', refusalMessage(id, op, connector))
  let outcome: string
  try {
    const audit = { actor: operatorId, action: 'retry-started', detail: op.state }
    outcome = (await executeOperation({ integrity: store, connector }, id, audit)).state
  } catch (error) {
    const [action, output] = failureOf(id, error)
    return reject(action, output)
  }
  await appendAudit(store, { operationId: id, actor: operatorId, action: 'retry', detail: outcome })
  return { code: outcome === 'succeeded' ? 0 : 1, output: `operation ${id} retried: ${outcome}` }
}
