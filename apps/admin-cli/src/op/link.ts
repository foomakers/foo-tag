import type { WriteConnector } from '@learnn/connectors'
import { appendAudit, getOperation, transitionOperation } from '@learnn/integrity'
import type { CommandResult } from '../check.js'
import type { IntegrityStore } from '@learnn/shared'

/**
 * `agent op <id> link <ref>`: bind an `uncertain` write to the external artifact the operator
 * found, after the connector confirms it exists. Anything else is a rejected, audited no-op.
 */
export async function linkOperation(
  store: IntegrityStore,
  connector: WriteConnector | undefined,
  req: { id: number; ref: string; operatorId: string },
): Promise<CommandResult> {
  const { id, ref, operatorId } = req
  const op = await getOperation(store, id)
  if (!op) return { code: 1, output: `operation ${id} not found` }
  const reject = async (action: string, output: string): Promise<CommandResult> => {
    await appendAudit(store, {
      operationId: id,
      actor: operatorId,
      action,
      detail: `${op.state}; ref=${ref}`,
    })
    return { code: 1, output }
  }
  if (op.state !== 'uncertain')
    return reject('link-noop', `operation ${id} is ${op.state}, not uncertain; nothing changed`)
  if (!connector) return reject('link-noconnector', `no connector configured for ${op.type}`)
  if (connector.unverifiable)
    return reject(
      'link-unverifiable',
      `no lookup tool for ${op.type}: a reference cannot be confirmed; operation stays uncertain`,
    )
  if (!(await connector.verifyRef(op.type, ref).catch(() => false)))
    return reject('link-rejected', `ref ${ref} not found for ${op.type}; operation stays uncertain`)
  if (
    !(await transitionOperation(
      store,
      id,
      { from: 'uncertain', to: 'succeeded' },
      { externalRef: ref },
    ))
  )
    return reject('link-noop', `operation ${id} was resolved concurrently; nothing changed`)
  await appendAudit(store, { operationId: id, actor: operatorId, action: 'link', detail: ref })
  return { code: 0, output: `operation ${id} linked to ${ref}: succeeded` }
}
