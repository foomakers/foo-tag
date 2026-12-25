import { getLimits, getTariff, setLimit, setTariff } from '@learnn/session'
import { bootstrapConfig } from './bootstrap.js'
import { fail, type CommandResult } from './check.js'
import type { Deps } from './probes.js'
import { runChecks } from './render.js'
import { monthKey, providerIds, type SessionStore } from '@learnn/shared'
import { openDynamoPorts } from '@learnn/storage-dynamodb'
import { openDb, sessionStore, type Db } from '@learnn/storage-sqlite'

const USAGE = `usage:
  budget set-limit <run|job|day> <micro-dollars>
  budget set-tariff <model> <input-micro-per-token> <output-micro-per-token>
  budget set-cap <provider> <micro-dollars>
  budget unset-cap <provider>
  budget show [model]`

const int = (s: string | undefined): number => {
  const n = Number(s)
  if (!s || !/^\d+$/.test(s) || !Number.isSafeInteger(n))
    throw new SyntaxError('not an integer in the supported micro-dollar range')
  return n
}

function modelName(value: string | undefined): string {
  if (!value?.trim()) throw new SyntaxError(USAGE)
  return value
}

async function updateLimit(
  store: SessionStore,
  scope: string | undefined,
  amount: string | undefined,
): Promise<string> {
  if (scope !== 'run' && scope !== 'job' && scope !== 'day') throw new SyntaxError(USAGE)
  const limit = int(amount)
  await setLimit(store, scope, limit)
  return `${scope} limit = ${limit} micro-dollars`
}

const provider = (value: string | undefined): string => {
  if (!providerIds.some(id => id === value)) throw new SyntaxError(USAGE)
  return value as string
}

async function updateCap(
  store: SessionStore,
  cmd: 'set-cap' | 'unset-cap',
  name: string | undefined,
  amount: string | undefined,
): Promise<string> {
  const id = provider(name)
  if (cmd === 'unset-cap') {
    await store.setProviderCap(id, undefined)
    return `${id} monthly cap removed`
  }
  const cap = int(amount)
  await store.setProviderCap(id, cap)
  return `${id} monthly cap = ${cap} micro-dollars`
}

async function showLimits(store: SessionStore): Promise<string> {
  const providers = await store.providerMonths(monthKey(new Date()))
  return JSON.stringify({
    ...(await getLimits(store)),
    ...(providers.length > 0 && { providers }),
  })
}

type Handler = (store: SessionStore, args: readonly (string | undefined)[]) => Promise<string>

async function setTariffCommand(store: SessionStore, [a, b, c]: readonly (string | undefined)[]) {
  const model = modelName(a)
  const input = int(b)
  const output = int(c)
  await setTariff(store, model, { inputMicroPerToken: input, outputMicroPerToken: output })
  return `tariff ${model} = ${input} in / ${output} out micro-dollars per token`
}

const COMMANDS: Record<string, { args: readonly number[]; run: Handler }> = {
  'set-limit': { args: [2], run: (store, [a, b]) => updateLimit(store, a, b) },
  'set-tariff': { args: [3], run: setTariffCommand },
  'set-cap': { args: [2], run: (store, [a, b]) => updateCap(store, 'set-cap', a, b) },
  'unset-cap': { args: [1], run: (store, [a]) => updateCap(store, 'unset-cap', a, undefined) },
  show: {
    args: [0, 1],
    run: async (store, [a]) =>
      a === undefined
        ? showLimits(store)
        : JSON.stringify((await getTariff(store, modelName(a))) ?? null),
  },
}

/** Operator-managed budget limits and tariffs (integer micro-dollars). Returns the output line(s). */
export async function runBudgetCommand(
  store: SessionStore,
  argv: readonly string[],
): Promise<string> {
  const [cmd, ...args] = argv
  const command = Object.hasOwn(COMMANDS, cmd ?? '') ? COMMANDS[cmd as string] : undefined
  if (!command?.args.includes(args.length)) throw new SyntaxError(USAGE)
  return command.run(store, args)
}

/** Budget of the serverless stack: needs the table and AWS credentials, not the service keys. */
async function dynamoBudget(
  argv: readonly string[],
  env: NodeJS.ProcessEnv,
): Promise<CommandResult> {
  try {
    const { session } = await openDynamoPorts(env)
    return { output: await runBudgetCommand(session, argv), code: 0 }
  } catch (err) {
    if (err instanceof SyntaxError) return { output: err.message, code: 2 }
    return runChecks([fail('budget', err instanceof Error ? err.message : String(err))])
  }
}

/** Writes the store that `STORAGE` selects, as the service does. */
export async function budget(
  argv: readonly string[],
  deps: Pick<Deps, 'env'>,
): Promise<CommandResult> {
  const storage = deps.env['STORAGE'] ?? 'sqlite'
  if (storage === 'dynamodb') return dynamoBudget(argv, deps.env)
  if (storage !== 'sqlite')
    return runChecks([fail('budget', `STORAGE must be "sqlite" or "dynamodb", got "${storage}"`)])
  const { value: config, check } = bootstrapConfig(deps.env)
  if (!config) return runChecks([check])
  let db: Db | undefined
  try {
    db = openDb(config.dbPath)
    return { output: await runBudgetCommand(sessionStore(db), argv), code: 0 }
  } catch (err) {
    if (err instanceof SyntaxError) return { output: err.message, code: 2 }
    return { output: 'FAIL budget: cannot access database', code: 1 }
  } finally {
    db?.close()
  }
}
