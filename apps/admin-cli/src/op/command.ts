import { SqliteAllowlistStore } from '@learnn/collaboration'
import { getOperation } from '@learnn/integrity'
import type { CommandResult } from '../check.js'
import { authenticate } from '../commands/manage-grant.js'
import type { Deps } from '../probes.js'
import { linkOperation } from './link.js'
import { retryOperation } from './retry.js'
import { integrityStore, openExistingDb, type Db } from '@learnn/storage-sqlite'

export const OP_USAGE = 'op <id> link <external-ref> | op <id> retry'

type OpRequest = { id: number; action: 'link'; ref: string } | { id: number; action: 'retry' }

function parse([idText, action, ref, ...rest]: readonly string[]): OpRequest | undefined {
  const id = Number(idText)
  if (!Number.isSafeInteger(id) || id < 1 || rest.length > 0) return undefined
  if (action === 'link' && ref) return { id, action, ref }
  if (action === 'retry' && ref === undefined) return { id, action }
  return undefined
}

async function operatorOf({ env, fetch }: Deps): Promise<string | CommandResult> {
  const userToken = env['SLACK_USER_TOKEN']
  const botToken = env['SLACK_BOT_TOKEN']
  if (!env['DB_PATH'] || !userToken || !botToken)
    return { code: 1, output: 'Set DB_PATH, SLACK_USER_TOKEN and SLACK_BOT_TOKEN.' }
  const operatorId = await authenticate(userToken, botToken, fetch)
  return operatorId ?? { code: 1, output: 'Cannot verify a Slack user in the bot workspace.' }
}

async function handle(
  db: Db,
  deps: Deps,
  req: OpRequest,
  operatorId: string,
): Promise<CommandResult> {
  const type = (await getOperation(integrityStore(db), req.id))?.type
  const connector = type ? deps.connectors?.(type) : undefined
  return req.action === 'link'
    ? linkOperation(db, connector, { id: req.id, ref: req.ref, operatorId })
    : retryOperation(db, connector, { id: req.id, operatorId })
}

/** Parse `op <id> link <ref>` / `op <id> retry`, authorize the Slack user as admin, run the handler. */
export async function opCommand(args: readonly string[], deps: Deps): Promise<CommandResult> {
  const req = parse(args)
  if (!req) return { code: 2, output: `usage: agent ${OP_USAGE}` }
  const operatorId = await operatorOf(deps)
  if (typeof operatorId !== 'string') return operatorId
  let db: Db | undefined
  try {
    db = openExistingDb(deps.env['DB_PATH'] as string)
    if (!new SqliteAllowlistStore(db).isAdminAnywhere(operatorId))
      return { code: 1, output: 'Only a channel admin can resolve operations.' }
    return await handle(db, deps, req, operatorId)
  } catch {
    return {
      code: 1,
      output: 'Cannot resolve the operation. Check DB_PATH and the service database.',
    }
  } finally {
    db?.close()
  }
}
