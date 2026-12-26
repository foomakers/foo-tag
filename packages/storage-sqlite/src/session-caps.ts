import {
  capAlertDue,
  monthKey,
  subscriptionProviderId,
  type BudgetStore,
  type CapAlert,
  type ProviderMonth,
} from '@learnn/shared'
import type { Db } from './open.js'
import { readIfPresent } from './read.js'

export const SCOPES = ['run', 'job', 'day'] as const

export const assertMicro = (n: number, what: string): void => {
  if (!Number.isSafeInteger(n) || n < 0)
    throw new Error(`${what} must be a non-negative integer (micro-dollars)`)
}

export const capQueries = (db: Db) => {
  const cap = (provider: string): number | undefined =>
    db
      .prepare('SELECT cap_micro FROM budget_provider_caps WHERE provider = ?')
      .pluck()
      .get(provider) as number | undefined
  const monthSpent = (month: string, provider: string): number =>
    (db
      .prepare('SELECT spent_micro FROM budget_provider_months WHERE month = ? AND provider = ?')
      .pluck()
      .get(month, provider) as number | undefined) ?? 0
  return { cap, monthSpent }
}

/** Synchronous, so a caller can include it in its transaction. */
export function writeProviderCap(db: Db, provider: string, capMicro: number | undefined): void {
  if (capMicro === undefined) {
    db.prepare('DELETE FROM budget_provider_caps WHERE provider = ?').run(provider)
    return
  }
  assertMicro(capMicro, 'cap')
  db.prepare(
    `INSERT INTO budget_provider_caps (provider, cap_micro) VALUES (?, ?)
       ON CONFLICT(provider) DO UPDATE SET cap_micro = excluded.cap_micro`,
  ).run(provider, capMicro)
}

export const budgetCaps = (
  db: Db,
): Pick<BudgetStore, 'addSpend' | 'setProviderCap' | 'getProviderCaps'> => ({
  addSpend: async (keys, costMicro, usage) => {
    assertMicro(costMicro, 'cost')
    const add = db.prepare(
      `INSERT INTO budget_ledger (scope, key, spent_micro) VALUES (?, ?, ?)
         ON CONFLICT(scope, key) DO UPDATE SET spent_micro = spent_micro + excluded.spent_micro`,
    )
    const addMonth = db.prepare(
      `INSERT INTO budget_provider_months (month, provider, spent_micro, input_tokens, output_tokens)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(month, provider) DO UPDATE SET spent_micro = spent_micro + excluded.spent_micro,
           input_tokens = input_tokens + excluded.input_tokens,
           output_tokens = output_tokens + excluded.output_tokens`,
    )
    const split = keys.month.indexOf(':')
    db.transaction(() => {
      if (keys.settlementId !== undefined) {
        const claim = db
          .prepare('INSERT INTO budget_settlements (id) VALUES (?) ON CONFLICT(id) DO NOTHING')
          .run(keys.settlementId)
        if (!claim.changes) return
      }
      for (const scope of SCOPES) add.run(scope, keys[scope], costMicro)
      addMonth.run(
        keys.month.slice(0, split),
        keys.month.slice(split + 1),
        costMicro,
        usage?.inputTokens ?? 0,
        usage?.outputTokens ?? 0,
      )
    })()
  },
  setProviderCap: async (provider, capMicro) => writeProviderCap(db, provider, capMicro),
  getProviderCaps: async () =>
    Object.fromEntries(
      db.prepare('SELECT provider, cap_micro FROM budget_provider_caps').raw().all() as [
        string,
        number,
      ][],
    ),
})

interface MonthRow {
  id: string
  spent_micro: number | null
  cap: number | null
  input_tokens?: number | null
  output_tokens?: number | null
}

const providerMonth = ({
  id,
  spent_micro,
  cap,
  input_tokens,
  output_tokens,
}: MonthRow): ProviderMonth => ({
  provider: id,
  used: spent_micro ?? 0,
  ...(cap === null ? {} : { cap }),
  ...(id === subscriptionProviderId && input_tokens != null && output_tokens != null
    ? { inputTokens: input_tokens, outputTokens: output_tokens }
    : {}),
})

export const capReports = (
  db: Db,
  { cap, monthSpent }: ReturnType<typeof capQueries>,
): Pick<BudgetStore, 'providerMonths' | 'recordCapAlert' | 'capAlerts'> => ({
  providerMonths: async month => {
    const read = readIfPresent(db, 'budget_provider_months', ['month', 'provider'], () =>
      (
        db
          .prepare(
            `SELECT m.*, p.provider AS id, c.cap_micro AS cap
             FROM (SELECT provider FROM budget_provider_months WHERE month = ?
                   UNION SELECT provider FROM budget_provider_caps) p
             LEFT JOIN budget_provider_months m ON m.provider = p.provider AND m.month = ?
             LEFT JOIN budget_provider_caps c ON c.provider = p.provider
             ORDER BY p.provider`,
          )
          .all(month, month) as MonthRow[]
      ).map(providerMonth),
    )
    return read.available ? read.value : []
  },
  recordCapAlert: async (provider, at) =>
    db.transaction((): CapAlert | undefined => {
      const capMicro = cap(provider)
      const month = monthKey(at)
      const spentMicro = monthSpent(month, provider)
      if (capMicro === undefined || !capAlertDue(spentMicro, capMicro)) return undefined
      const alert = { provider, month, spentMicro, capMicro, at: at.toISOString() }
      const { changes } = db
        .prepare(
          `INSERT INTO budget_cap_alerts (month, provider, spent_micro, cap_micro, at)
           VALUES (?, ?, ?, ?, ?) ON CONFLICT(month, provider) DO NOTHING`,
        )
        .run(month, provider, spentMicro, capMicro, alert.at)
      return changes ? alert : undefined
    })(),
  capAlerts: async month =>
    db
      .prepare(
        `SELECT provider, month, spent_micro AS spentMicro, cap_micro AS capMicro, at
           FROM budget_cap_alerts WHERE month = ? ORDER BY provider`,
      )
      .all(month) as CapAlert[],
})
