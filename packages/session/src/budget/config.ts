import type { LimitScope, Limits, Tariff } from './arithmetic.js'
import { type Db } from '@learnn/storage-sqlite'

const assertMicro = (n: number, what: string): void => {
  if (!Number.isSafeInteger(n) || n < 0)
    throw new Error(`${what} must be a non-negative integer (micro-dollars)`)
}

/** Operator-configured limit for a scope (micro-dollars). */
export function setLimit(db: Db, scope: LimitScope, limitMicro: number): void {
  assertMicro(limitMicro, 'limit')
  db.prepare(
    `INSERT INTO budget_limits (scope, limit_micro) VALUES (?, ?)
     ON CONFLICT(scope) DO UPDATE SET limit_micro = excluded.limit_micro`,
  ).run(scope, limitMicro)
}

export function getLimits(db: Db): Limits {
  const rows = db.prepare('SELECT scope, limit_micro FROM budget_limits').all() as {
    scope: LimitScope
    limit_micro: number
  }[]
  return Object.fromEntries(rows.map(r => [r.scope, r.limit_micro]))
}

/** Operator-configured per-token price of a model (micro-dollars per token). */
export function setTariff(db: Db, model: string, tariff: Tariff): void {
  assertMicro(tariff.inputMicroPerToken, 'input tariff')
  assertMicro(tariff.outputMicroPerToken, 'output tariff')
  db.prepare(
    `INSERT INTO budget_tariffs (model, input_micro_per_token, output_micro_per_token)
     VALUES (?, ?, ?)
     ON CONFLICT(model) DO UPDATE SET input_micro_per_token = excluded.input_micro_per_token,
       output_micro_per_token = excluded.output_micro_per_token`,
  ).run(model, tariff.inputMicroPerToken, tariff.outputMicroPerToken)
}

export function getTariff(db: Db, model: string): Tariff | undefined {
  const row = db
    .prepare(
      'SELECT input_micro_per_token AS i, output_micro_per_token AS o FROM budget_tariffs WHERE model = ?',
    )
    .get(model) as { i: number; o: number } | undefined
  return row && { inputMicroPerToken: row.i, outputMicroPerToken: row.o }
}
