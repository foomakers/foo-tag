import type { Db } from '@learnn/shared'
import { applyBudgetSchema, getLimits, setLimit, setTariff } from '@learnn/session'

const USAGE = `usage:
  budget set-limit <run|job|day> <micro-dollars>
  budget set-tariff <model> <input-micro-per-token> <output-micro-per-token>
  budget show`

const int = (s: string | undefined): number => {
  if (s === undefined || !/^\d+$/.test(s)) throw new Error(`not an integer: ${s ?? '(missing)'}`)
  return Number(s)
}

/** Operator-managed budget limits and tariffs (integer micro-dollars). Returns the output line(s). */
export function runBudgetCommand(db: Db, argv: readonly string[]): string {
  applyBudgetSchema(db)
  const [cmd, a, b, c] = argv
  if (cmd === 'set-limit' && (a === 'run' || a === 'job' || a === 'day')) {
    setLimit(db, a, int(b))
    return `${a} limit = ${int(b)} micro-dollars`
  }
  if (cmd === 'set-tariff' && a) {
    setTariff(db, a, { inputMicroPerToken: int(b), outputMicroPerToken: int(c) })
    return `tariff ${a} = ${int(b)} in / ${int(c)} out micro-dollars per token`
  }
  if (cmd === 'show') return JSON.stringify(getLimits(db))
  throw new Error(USAGE)
}
