import type { WriteConnector } from '@learnn/connectors'
import { executeOperation } from '@learnn/execution'
import { appendAudit, getOperation } from '@learnn/integrity'
import type { Db } from '@learnn/shared'
import type { CommandResult } from '../check.js'

/**
 * `agent op <id> retry`: re-execute a `failed` or `uncertain` write on its stored idempotency
 * key, so a write that actually landed collapses to one effect. A key-less uncertain write is
 * refused (a blind repeat could duplicate it): the operator must `link` instead.
 */
export async function retryOperation(
  db: Db,
  connector: WriteConnector | undefined,
  req: { id: number; operatorId: string },
): Promise<CommandResult> {
  const { id, operatorId } = req
  const op = getOperation(db, id)
  if (!op) return { code: 1, output: `operation ${id} not found` }
  const reject = (action: string, output: string): CommandResult => {
    appendAudit(db, { operationId: id, actor: operatorId, action, detail: op.state })
    return { code: 1, output }
  }
  if (op.state !== 'failed' && op.state !== 'uncertain')
    return reject('retry-noop', `operation ${id} is ${op.state}; nothing to retry`)
  if (!connector) return { code: 1, output: `no connector configured for ${op.type}` }
  if (op.state === 'uncertain' && !op.idempotencyKey)
    return reject(
      'retry-rejected',
      `operation ${id} has no idempotency key; retry could duplicate it. Use: agent op ${id} link <external-ref>`,
    )
  let outcome: string
  try {
    outcome = (await executeOperation({ db, connector }, id)).state
  } catch {
    return reject('retry-noop', `operation ${id} was resolved concurrently; nothing changed`)
  }
  appendAudit(db, { operationId: id, actor: operatorId, action: 'retry', detail: outcome })
  return { code: outcome === 'succeeded' ? 0 : 1, output: `operation ${id} retried: ${outcome}` }
}
