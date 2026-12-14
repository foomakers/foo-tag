import { budget } from './budget.js'
import type { CommandResult } from './check.js'
import { doctor } from './commands/doctor.js'
import { init } from './commands/init.js'
import { grantCommand, GRANT_USAGE } from './commands/manage-grant.js'
import { status } from './commands/status.js'
import type { Deps } from './probes.js'

export const packageName = '@learnn/admin-cli'

export { runBudgetCommand } from './budget.js'
const USAGE = `usage: agent <command>

commands:
  init     validate Slack, binding, connectors, storage and sandbox config
  status   print queue, runs, uncertain operations, budget, backup age and pilot KPIs
  budget   set-limit, set-tariff or show [model] in micro-dollars
  doctor   run non-destructive checks; non-zero exit on any failure
  ${GRANT_USAGE}`

/** Dispatch `argv` (without node/script) to a command. Unknown command → usage, exit 2. */
export async function run(argv: readonly string[], deps: Deps): Promise<CommandResult> {
  const [cmd, ...args] = argv
  switch (cmd) {
    case 'init':
      return init(deps)
    case 'status':
      return argv.length === 1 ? status(deps) : { output: USAGE, code: 2 }
    case 'budget':
      return budget(args, deps)
    case 'doctor':
      return doctor(deps)
    case 'allowlist':
    case 'admin':
      return grantCommand(argv, deps)
    case '--help':
    case '-h':
      return { output: USAGE, code: 0 }
    default:
      return { output: USAGE, code: 2 }
  }
}
