import {
  blockPeriod,
  capAlertDue,
  dayKey,
  monthCapReason,
  monthKey,
  providerMonthKey,
  subscriptionProviderId,
  StorageError,
  withinLimits,
  worstCase,
  type BudgetCheck,
  type BudgetStore,
  type CapAlert,
  type LedgerKeys,
  type LimitScope,
  type PlacedBlock,
  type ProviderMonth,
  type SpendKeys,
  type Tariff,
  type TokenUsage,
} from '@learnn/shared'
import type { Item, Table, TxOp } from './client.js'
import { P, pad, subscriptionKey } from './keys.js'

const SCOPES = ['run', 'job', 'day', 'month'] as const
const MAX_ATTEMPTS = 8

const assertMicro = (n: number, what: string): void => {
  if (!Number.isSafeInteger(n) || n < 0)
    throw new Error(`${what} must be a non-negative integer (micro-dollars)`)
}

const limits = async (t: Table): Promise<Partial<Record<LimitScope, number>>> =>
  Object.fromEntries((await t.query(P.limits)).map(i => [i.sk, i['limitMicro'] as number]))

const caps = async (t: Table): Promise<Record<string, number>> =>
  Object.fromEntries((await t.query(P.providerCaps)).map(i => [i.sk, i['capMicro'] as number]))

const monthSpent = async (t: Table, key: string): Promise<number> =>
  ((await t.get(P.ledger('month'), key))?.['spentMicro'] as number | undefined) ?? 0

const spent = async (t: Table, keys: LedgerKeys) => {
  const of = async (scope: LimitScope): Promise<number> =>
    ((await t.get(P.ledger(scope), keys[scope]))?.['spentMicro'] as number | undefined) ?? 0
  return { run: await of('run'), job: await of('job'), day: await of('day') }
}

interface Block {
  id: number
  scope: string
  day: string
}

/** A block placed in a period before the one of `day` (`month:` blocks: the Rome month). */
const isStale = (b: Block, day: string): boolean =>
  blockPeriod(b.scope, b.day) < blockPeriod(b.scope, day)

/** Active (not cleared) budget blocks, oldest first. */
const activeBlocks = async (t: Table): Promise<(Block & { reason: string })[]> =>
  (await t.query(P.blocks))
    .filter(b => b['type'] === 'budget' && b['clearedAt'] === undefined)
    .map(b => ({
      id: b['id'] as number,
      scope: b['scope'] as string,
      day: b['day'] as string,
      reason: b['reason'] as string,
    }))

/** Where a refused check places its block. */
interface Place {
  scope: string
  binding: PlacedBlock['binding']
  reason: string
}

const clearOp = (b: Block, at: Date): TxOp => ({
  update: { pk: P.blocks, sk: pad(b.id) },
  expr: 'SET clearedAt = :at',
  cond: 'attribute_not_exists(clearedAt)',
  values: { ':at': at.toISOString() },
})

const markerOp = (scope: string, id: number, old?: Block): TxOp => ({
  put: { pk: P.blockActive, sk: scope, blockId: id },
  ...(old
    ? { cond: 'blockId = :o', values: { ':o': old.id } }
    : { cond: 'attribute_not_exists(pk)' }),
})

interface Sweep {
  t: Table
  at: Date
  active: Block[]
  stale: Block[]
}

const unmark = (b: Block): TxOp => ({
  del: { pk: P.blockActive, sk: b.scope },
  cond: 'blockId = :b',
  values: { ':b': b.id },
})

/** Place a new block of `place` (replacing a stale marker of the same scope). */
async function placeNew({ t, at, stale }: Sweep, place: Place) {
  const id = await t.nextSeq('blocks')
  const old = stale.find(b => b.scope === place.scope)
  const block = { pk: P.blocks, sk: pad(id), id, type: 'budget', scope: place.scope }
  return {
    ops: [
      { put: { ...block, reason: place.reason, day: dayKey(at) } },
      markerOp(place.scope, id, old),
    ] as TxOp[],
    replaced: old,
    placed: { id, ...place, fresh: true } as PlacedBlock,
  }
}

/** The write that sweeps `stale` and, when asked, places (or reuses) the block of `place`. */
async function plan(sweep: Sweep, place?: Place) {
  const { at, active, stale } = sweep
  const ops: TxOp[] = stale.map(b => clearOp(b, at))
  const live = place && active.find(b => b.scope === place.scope && !stale.includes(b))
  if (place && live)
    return { ops: [...ops, ...stale.map(unmark)], placed: { id: live.id, ...place, fresh: false } }
  const fresh = place && (await placeNew(sweep, place))
  const unmarked = stale.filter(b => b !== fresh?.replaced).map(unmark)
  return { ops: [...ops, ...(fresh?.ops ?? []), ...unmarked], placed: fresh?.placed }
}

/**
 * Sweep + decision + placement in ONE all-or-nothing write (retried on contention):
 * a failure while placing also undoes the sweep. `choose` reads what it needs and
 * returns where to place a block, or nothing when no block is needed.
 */
async function sweepAndPlace(
  t: Table,
  at: Date,
  choose: () => Promise<Place | undefined>,
): Promise<PlacedBlock | undefined> {
  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
    const active = await activeBlocks(t)
    const stale = active.filter(b => isStale(b, dayKey(at)))
    const { ops, placed } = await plan({ t, at, active, stale }, await choose())
    if (ops.length === 0 || (await t.transact(ops))) return placed
  }
  throw new StorageError('budget check kept conflicting', { transient: true })
}

async function decide(
  t: Table,
  req: Parameters<BudgetStore['checkBudget']>[0],
  at: Date,
): Promise<{ allowed: true; worstCase: number } | Place> {
  if (req.promptTokens === null)
    return {
      scope: `run:${req.runId}`,
      binding: 'input',
      reason: `no reliable input token limit for model ${req.model}`,
    }
  const { provider } = req
  if (provider === undefined)
    return {
      scope: `model:${req.model}`,
      binding: 'provider',
      reason: `no provider for model ${req.model}`,
    }
  const tariff = await tariffOf(t, req.model, provider)
  const worst = worstCase(tariff, req.promptTokens, req.maxOutputTokens)
  if (provider === subscriptionProviderId && worst === 0) return { allowed: true, worstCase: 0 }
  const keys = { run: req.runId, job: req.jobId, day: dayKey(at) }
  const month = providerMonthKey(provider, at)
  const verdict = withinLimits(worst, await spent(t, keys), await limits(t), {
    spent: await monthSpent(t, month),
    cap: (await caps(t))[provider],
  })
  if (verdict.ok && worst !== undefined) return { allowed: true, worstCase: worst }
  const binding = verdict.ok ? 'tariff' : verdict.binding
  if (binding === 'tariff')
    return { scope: `model:${req.model}`, binding, reason: `no price for model ${req.model}` }
  if (binding === 'month')
    return { scope: `month:${month}`, binding, reason: monthCapReason(provider, at) }
  return {
    scope: `${binding}:${keys[binding]}`,
    binding,
    reason: `${binding} budget limit would be exceeded`,
  }
}

async function tariffOf(t: Table, model: string, provider?: string): Promise<Tariff | undefined> {
  if (provider === subscriptionProviderId) {
    const models = (await t.get(P.config, subscriptionKey(provider)))?.['pricedModels']
    return Array.isArray(models) && models.includes(model)
      ? { inputMicroPerToken: 0, outputMicroPerToken: 0 }
      : undefined
  }
  const i = await t.get(P.tariffs, model)
  return i && { inputMicroPerToken: i['in'] as number, outputMicroPerToken: i['out'] as number }
}

/** The write behind a cap change: a removed cap has no item. */
export function providerCapOp(provider: string, capMicro: number | undefined): TxOp {
  if (capMicro === undefined) return { del: { pk: P.providerCaps, sk: provider } }
  assertMicro(capMicro, 'cap')
  return { put: { pk: P.providerCaps, sk: provider, capMicro } }
}

const config = (t: Table) => ({
  setLimit: async (scope: LimitScope, limitMicro: number) => {
    assertMicro(limitMicro, 'limit')
    await t.put({ pk: P.limits, sk: scope, limitMicro })
  },
  getLimits: () => limits(t),
  setProviderCap: async (provider: string, capMicro: number | undefined) => {
    await t.transact([providerCapOp(provider, capMicro)])
  },
  getProviderCaps: () => caps(t),
  setTariff: async (model: string, tariff: Tariff) => {
    assertMicro(tariff.inputMicroPerToken, 'input tariff')
    assertMicro(tariff.outputMicroPerToken, 'output tariff')
    await t.put({
      pk: P.tariffs,
      sk: model,
      in: tariff.inputMicroPerToken,
      out: tariff.outputMicroPerToken,
    })
  },
  getTariff: (model: string, provider?: string) => tariffOf(t, model, provider),
})

const sweeping = (t: Table) => ({
  sweepBlocks: async (at: Date) => {
    const stale = (await activeBlocks(t)).filter(b => isStale(b, dayKey(at)))
    let cleared = 0
    for (const b of stale) {
      const ok = await t.transact([
        {
          update: { pk: P.blocks, sk: pad(b.id) },
          expr: 'SET clearedAt = :at',
          cond: 'attribute_not_exists(clearedAt)',
          values: { ':at': at.toISOString() },
        },
        { del: { pk: P.blockActive, sk: b.scope } },
      ])
      if (ok) cleared += 1
    }
    return cleared
  },
  spent: (keys: LedgerKeys) => spent(t, keys),
  addSpend: async (keys: SpendKeys, costMicro: number, usage?: TokenUsage) => {
    assertMicro(costMicro, 'cost')
    const n = await t.nextSeq('ledger')
    const ops = SCOPES.map((scope): TxOp => {
      const tokens = scope === 'month' && usage
      return {
        update: { pk: P.ledger(scope), sk: keys[scope] },
        expr:
          'SET createdSeq = if_not_exists(createdSeq, :n) ADD spentMicro :c' +
          (tokens ? ', inputTokens :i, outputTokens :o' : ''),
        values: {
          ':n': n,
          ':c': costMicro,
          ...(tokens ? { ':i': tokens.inputTokens, ':o': tokens.outputTokens } : {}),
        },
      }
    })
    if (keys.settlementId !== undefined)
      ops.push({
        put: { pk: P.budgetSettlements, sk: keys.settlementId },
        cond: 'attribute_not_exists(pk)',
      })
    // The optional claim is the transaction's only condition.
    const ok = await t.transact(ops)
    if (!ok && keys.settlementId === undefined) throw new StorageError('addSpend refused')
  },
})

const checks = (t: Table) => ({
  checkBudget: async (
    req: Parameters<BudgetStore['checkBudget']>[0],
    at: Date,
  ): Promise<BudgetCheck> => {
    let verdict: Awaited<ReturnType<typeof decide>> | undefined
    const placed = await sweepAndPlace(t, at, async () => {
      verdict = await decide(t, req, at)
      return 'allowed' in verdict ? undefined : verdict
    })
    if (verdict && 'allowed' in verdict) return verdict
    return { allowed: false, ...(placed as PlacedBlock) }
  },
  managedBlock: async (runId: string, provider: string, at: Date) => {
    const configured = await limits(t)
    const binding = (['day', 'job', 'run'] as const).find(s => configured[s] !== undefined)
    const capped = (await caps(t))[provider] !== undefined
    const scope = `run:${runId}`
    return sweepAndPlace(t, at, async () =>
      binding
        ? { scope, binding, reason: `Managed Agents cannot enforce the ${binding} budget limit` }
        : capped
          ? {
              scope,
              binding: 'month',
              reason: `Managed Agents cannot enforce the monthly cap for provider ${provider}`,
            }
          : undefined,
    )
  },
})

const alertOf = (i: Item): CapAlert => ({
  provider: i['provider'] as string,
  month: i['month'] as string,
  spentMicro: i['spentMicro'] as number,
  capMicro: i['capMicro'] as number,
  at: i['at'] as string,
})

const reports = (t: Table) => ({
  providerMonths: async (month: string): Promise<readonly ProviderMonth[]> => {
    const configured = await caps(t)
    const rows = new Map(
      (await t.query(P.ledger('month'), `${month}:`)).map(i => [i.sk.slice(month.length + 1), i]),
    )
    return [...new Set([...rows.keys(), ...Object.keys(configured)])].sort().map(provider => {
      const row = rows.get(provider)
      return {
        provider,
        used: (row?.['spentMicro'] as number | undefined) ?? 0,
        ...(configured[provider] === undefined ? {} : { cap: configured[provider] }),
        ...(provider === subscriptionProviderId && row
          ? {
              inputTokens: Number(row['inputTokens'] ?? 0),
              outputTokens: Number(row['outputTokens'] ?? 0),
            }
          : {}),
      }
    })
  },
  recordCapAlert: async (provider: string, at: Date): Promise<CapAlert | undefined> => {
    const capMicro = (await caps(t))[provider]
    const month = monthKey(at)
    const spentMicro = await monthSpent(t, providerMonthKey(provider, at))
    if (capMicro === undefined || !capAlertDue(spentMicro, capMicro)) return undefined
    const alert = { provider, month, spentMicro, capMicro, at: at.toISOString() }
    const won = await t.put(
      { pk: P.capAlerts, sk: `${month}:${provider}`, ...alert },
      'attribute_not_exists(pk)',
    )
    return won ? alert : undefined
  },
  capAlerts: async (month: string): Promise<readonly CapAlert[]> =>
    (await t.query(P.capAlerts, `${month}:`))
      .map(alertOf)
      .sort((a, b) => a.provider.localeCompare(b.provider)),
})

const views = (t: Table) => {
  const blocksOf = async (day: string) =>
    (await activeBlocks(t))
      .filter(b => blockPeriod(b.scope, b.day) === blockPeriod(b.scope, day))
      .map(({ scope, reason }) => ({ scope, reason }))
  return {
    activeBlocks: blocksOf,
    lastRunKey: async (prefix: string) =>
      (await t.query(P.ledger('run')))
        .filter(i => i.sk.startsWith(prefix))
        .sort((a, b) => (b['createdSeq'] as number) - (a['createdSeq'] as number))[0]?.sk,
    ledger: async (day: string) => ({
      available: true as const,
      value: {
        usage: await usage(t, day),
        limits: await limits(t),
        blocks: await blocksOf(day),
      },
    }),
  }
}

async function usage(t: Table, day: string) {
  const row = (scope: LimitScope) => (i: Item) => ({
    scope,
    key: i.sk,
    used: i['spentMicro'] as number,
  })
  return [
    ...(await t.query(P.ledger('run'))).map(row('run')),
    ...(await t.query(P.ledger('job'))).map(row('job')),
    ...(await t.query(P.ledger('day'))).filter(i => i.sk === day).map(row('day')),
  ]
}

export const budgetStore = (t: Table): BudgetStore =>
  ({ ...config(t), ...sweeping(t), ...checks(t), ...reports(t), ...views(t) }) as BudgetStore
