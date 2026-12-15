import { budget } from './budget.js'
import type { CommandResult } from './check.js'
import { doctor } from './commands/doctor.js'
import { init } from './commands/init.js'
import { grantCommand, GRANT_USAGE } from './commands/manage-grant.js'
import { restore } from './commands/restore.js'
import { status } from './commands/status.js'
import { readReplicaAgeMs } from '@learnn/integrity'
import type { Deps } from './probes.js'

export const packageName = '@learnn/admin-cli'

export { runBudgetCommand } from './budget.js'
const USAGE = `usage: agent <command>

commands:
  init     validate Slack, binding, connectors, storage and sandbox config
  status   print queue, runs, uncertain operations, budget, backup age and pilot KPIs
  budget   set-limit, set-tariff or show [model] in micro-dollars
  restore  rebuild the database from the Litestream replica on an empty host
  doctor   run non-destructive checks; non-zero exit on any failure
  ${GRANT_USAGE}`

const replicaAge = (deps: Deps) =>
  deps.replica ? readReplicaAgeMs(deps.replica, deps.now) : Promise.resolve(undefined)

const GRANT_COMMANDS = new Set(['allowlist', 'admin'])

async function runBare(cmd: 'status' | 'restore', deps: Deps): Promise<CommandResult> {
  return cmd === 'status' ? status(deps, await replicaAge(deps)) : restore(deps)
}

/** Dispatch `argv` (without node/script) to a command. Unknown command → usage, exit 2. */
export async function run(argv: readonly string[], deps: Deps): Promise<CommandResult> {
  const [cmd, ...args] = argv
  switch (cmd) {
    case 'init':
      return init(deps)
    case 'status':
    case 'restore':
      return argv.length === 1 ? runBare(cmd, deps) : { output: USAGE, code: 2 }
    case 'budget':
      return budget(args, deps)
    case 'doctor':
      return doctor(deps)
    case '--help':
    case '-h':
      return { output: USAGE, code: 0 }
    default:
      return GRANT_COMMANDS.has(String(cmd)) ? grantCommand(argv, deps) : { output: USAGE, code: 2 }
  }
}
