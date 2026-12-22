import { getLimits, getTariff, setLimit, setTariff } from '@learnn/session'
import { bootstrapConfig } from './bootstrap.js'
import type { CommandResult } from './check.js'
import type { Deps } from './probes.js'
import { runChecks } from './render.js'
import type { SessionStore } from '@learnn/shared'
import { openDb, sessionStore, type Db } from '@learnn/storage-sqlite'

const USAGE = `usage:
  budget set-limit <run|job|day> <micro-dollars>
  budget set-tariff <model> <input-micro-per-token> <output-micro-per-token>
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

/** Operator-managed budget limits and tariffs (integer micro-dollars). Returns the output line(s). */
export async function runBudgetCommand(
  store: SessionStore,
  argv: readonly string[],
): Promise<string> {
  const [cmd, a, b, c] = argv
  if (cmd === 'set-limit' && argv.length === 3) return updateLimit(store, a, b)
  if (cmd === 'set-tariff' && argv.length === 4) {
    const model = modelName(a)
    const input = int(b)
    const output = int(c)
    await setTariff(store, model, { inputMicroPerToken: input, outputMicroPerToken: output })
    return `tariff ${model} = ${input} in / ${output} out micro-dollars per token`
  }
  if (cmd === 'show' && argv.length === 1) return JSON.stringify(await getLimits(store))
  if (cmd === 'show' && argv.length === 2)
    return JSON.stringify((await getTariff(store, modelName(a))) ?? null)
  throw new SyntaxError(USAGE)
}

export async function budget(
  argv: readonly string[],
  deps: Pick<Deps, 'env'>,
): Promise<CommandResult> {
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
