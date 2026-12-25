import { getOperation } from '@learnn/integrity'
import { dynamoFailure } from '../bootstrap.js'
import { pass, type CommandResult } from '../check.js'
import { authenticate } from '../commands/manage-grant.js'
import { openStore, storeKind, type Store } from '../ports.js'
import type { Deps } from '../probes.js'
import { operationConnectors } from './connectors.js'
import { linkOperation } from './link.js'
import { retryOperation } from './retry.js'
import { openExistingDb } from '@learnn/storage-sqlite'

export const OP_USAGE = 'op <id> link <external-ref> | op <id> retry'

type OpRequest = { id: number; action: 'link'; ref: string } | { id: number; action: 'retry' }

function parse([idText, action, ref, ...rest]: readonly string[]): OpRequest | undefined {
  const id = Number(idText)
  if (!Number.isSafeInteger(id) || id < 1 || rest.length > 0) return undefined
  if (action === 'link' && ref) return { id, action, ref }
  if (action === 'retry' && ref === undefined) return { id, action }
  return undefined
}

async function operatorOf({ env, fetch }: Deps, sqlite: boolean): Promise<string | CommandResult> {
  const userToken = env['SLACK_USER_TOKEN']
  const botToken = env['SLACK_BOT_TOKEN']
  if (!userToken || !botToken || (sqlite && !env['DB_PATH']))
    return {
      code: 1,
      output: sqlite
        ? 'Set DB_PATH, SLACK_USER_TOKEN and SLACK_BOT_TOKEN.'
        : 'Set SLACK_USER_TOKEN and SLACK_BOT_TOKEN.',
    }
  const operatorId = await authenticate(userToken, botToken, fetch)
  return operatorId ?? { code: 1, output: 'Cannot verify a Slack user in the bot workspace.' }
}

async function handle(
  store: Store,
  deps: Deps,
  req: OpRequest,
  operatorId: string,
): Promise<CommandResult> {
  const { integrity } = store
  const type = (await getOperation(integrity, req.id))?.type
  const connectorFor =
    type && store.listConnectorDefinitions
      ? operationConnectors(
          deps.env,
          deps.connectorFetch ?? globalThis.fetch,
          await store.listConnectorDefinitions(),
        )
      : deps.connectors
  const connector = type ? connectorFor?.(type) : undefined
  return req.action === 'link'
    ? linkOperation(integrity, connector, { id: req.id, ref: req.ref, operatorId })
    : retryOperation(integrity, connector, { id: req.id, operatorId })
}

/** Parse `op <id> link <ref>` / `op <id> retry`, authorize the Slack user as admin, run the handler. */
export async function opCommand(args: readonly string[], deps: Deps): Promise<CommandResult> {
  const req = parse(args)
  if (!req) return { code: 2, output: `usage: agent ${OP_USAGE}` }
  const kind = storeKind(deps.env)
  if (typeof kind !== 'string') return { code: 1, output: kind.detail }
  const operatorId = await operatorOf(deps, kind === 'sqlite')
  if (typeof operatorId !== 'string') return operatorId
  let store: Store | undefined
  try {
    const { value, check } = await openStore(deps.env, path => ({
      value: openExistingDb(path),
      check: pass('database', 'opened the service database'),
    }))
    if (!value) return { code: 1, output: check.detail }
    store = value
    if (!(await store.allowlist.isAdminAnywhere(operatorId)))
      return { code: 1, output: 'Only a channel admin can resolve operations.' }
    return await handle(store, deps, req, operatorId)
  } catch (error) {
    return {
      code: 1,
      output:
        kind === 'dynamodb'
          ? dynamoFailure(error).detail
          : 'Cannot resolve the operation. Check DB_PATH and the service database.',
    }
  } finally {
    store?.close()
  }
}
