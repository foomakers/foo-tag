import {
  dayKey,
  StorageError,
  withinLimits,
  worstCase,
  type BudgetCheck,
  type BudgetStore,
  type LedgerKeys,
  type LimitScope,
  type PlacedBlock,
  type Tariff,
} from '@learnn/shared'
import type { Item, Table, TxOp } from './client.js'
import { P, pad } from './keys.js'

const SCOPES = ['run', 'job', 'day'] as const
const MAX_ATTEMPTS = 8

const assertMicro = (n: number, what: string): void => {
  if (!Number.isSafeInteger(n) || n < 0)
    throw new Error(`${what} must be a non-negative integer (micro-dollars)`)
}

const limits = async (t: Table): Promise<Partial<Record<LimitScope, number>>> =>
  Object.fromEntries((await t.query(P.limits)).map(i => [i.sk, i['limitMicro'] as number]))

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
  const live = place && active.find(b => b.scope === place.scope && b.day >= dayKey(at))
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
    const stale = active.filter(b => b.day < dayKey(at))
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
  const tariff = await tariffOf(t, req.model)
  const worst = worstCase(tariff, req.promptTokens, req.maxOutputTokens)
  const keys = { run: req.runId, job: req.jobId, day: dayKey(at) }
  const verdict = withinLimits(worst, await spent(t, keys), await limits(t))
  if (verdict.ok && worst !== undefined) return { allowed: true, worstCase: worst }
  const binding = verdict.ok ? 'tariff' : verdict.binding
  return binding === 'tariff'
    ? { scope: `model:${req.model}`, binding, reason: `no price for model ${req.model}` }
    : {
        scope: `${binding}:${keys[binding]}`,
        binding,
        reason: `${binding} budget limit would be exceeded`,
      }
}

async function tariffOf(t: Table, model: string): Promise<Tariff | undefined> {
  const i = await t.get(P.tariffs, model)
  return i && { inputMicroPerToken: i['in'] as number, outputMicroPerToken: i['out'] as number }
}

const config = (t: Table) => ({
  setLimit: async (scope: LimitScope, limitMicro: number) => {
    assertMicro(limitMicro, 'limit')
    await t.put({ pk: P.limits, sk: scope, limitMicro })
  },
  getLimits: () => limits(t),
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
  getTariff: (model: string) => tariffOf(t, model),
})

const sweeping = (t: Table) => ({
  sweepBlocks: async (at: Date) => {
    const stale = (await activeBlocks(t)).filter(b => b.day < dayKey(at))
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
  addSpend: async (keys: LedgerKeys, costMicro: number) => {
    assertMicro(costMicro, 'cost')
    const n = await t.nextSeq('ledger')
    const ok = await t.transact(
      SCOPES.map(
        (scope): TxOp => ({
          update: { pk: P.ledger(scope), sk: keys[scope] },
          expr: 'SET createdSeq = if_not_exists(createdSeq, :n) ADD spentMicro :c',
          values: { ':n': n, ':c': costMicro },
        }),
      ),
    )
    if (!ok) throw new StorageError('addSpend refused')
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
  managedBlock: async (runId: string, at: Date) => {
    const configured = await limits(t)
    const binding = (['day', 'job', 'run'] as const).find(s => configured[s] !== undefined)
    const placed = await sweepAndPlace(t, at, async () =>
      binding
        ? {
            scope: `run:${runId}`,
            binding,
            reason: `Managed Agents cannot enforce the ${binding} budget limit`,
          }
        : undefined,
    )
    return placed
  },
})

const views = (t: Table) => {
  const blocksOf = async (day: string) =>
    (await activeBlocks(t))
      .filter(b => b.day === day)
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
  ({ ...config(t), ...sweeping(t), ...checks(t), ...views(t) }) as BudgetStore
