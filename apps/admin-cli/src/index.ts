import { budget } from './budget.js'
import type { CommandResult } from './check.js'
import { doctor } from './commands/doctor.js'
import { opCommand, OP_USAGE } from './op/command.js'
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
  ${OP_USAGE}
  ${GRANT_USAGE}`

type Handler = (argv: readonly string[], deps: Deps) => CommandResult | Promise<CommandResult>

const usage = (code: number): CommandResult => ({ output: USAGE, code })

const replicaAge = (deps: Deps) =>
  deps.replica ? readReplicaAgeMs(deps.replica, deps.now) : Promise.resolve(undefined)

const bare =
  (fn: (deps: Deps) => CommandResult | Promise<CommandResult>): Handler =>
  (argv, deps) =>
    argv.length === 1 ? fn(deps) : usage(2)

const COMMANDS: Record<string, Handler> = {
  init: (_argv, deps) => init(deps),
  status: bare(async deps => status(deps, await replicaAge(deps))),
  restore: bare(restore),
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
