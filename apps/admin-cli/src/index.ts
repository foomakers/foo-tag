import { budget } from './budget.js'
import type { CommandResult } from './check.js'
import { doctor } from './commands/doctor.js'
import { opCommand, OP_USAGE } from './op/command.js'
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
  ${OP_USAGE}
  ${GRANT_USAGE}`

type Handler = (argv: readonly string[], deps: Deps) => CommandResult | Promise<CommandResult>

const usage = (code: number): CommandResult => ({ output: USAGE, code })

const COMMANDS: Record<string, Handler> = {
  init: (_argv, deps) => init(deps),
  status: (argv, deps) => (argv.length === 1 ? status(deps) : usage(2)),
  budget: (argv, deps) => budget(argv.slice(1), deps),
  doctor: (_argv, deps) => doctor(deps),
  allowlist: grantCommand,
  admin: grantCommand,
  op: (argv, deps) => opCommand(argv.slice(1), deps),
  '--help': () => usage(0),
  '-h': () => usage(0),
}

/** Dispatch `argv` (without node/script) to a command. Unknown command → usage, exit 2. */
export async function run(argv: readonly string[], deps: Deps): Promise<CommandResult> {
  const handler = Object.hasOwn(COMMANDS, argv[0] ?? '') ? COMMANDS[argv[0] as string] : undefined
  return handler ? handler(argv, deps) : usage(2)
}
