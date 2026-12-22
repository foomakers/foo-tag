import { withinLimits, worstCase, type LimitScope, type Totals } from './arithmetic.js'
import { getLimits, getTariff } from './config.js'
import { dayKey, sweepBudgetBlocks } from './reset.js'
import { applyBudgetSchema } from './schema.js'
import { type Db } from '@learnn/storage-sqlite'

export interface BudgetRequest {
  readonly runId: string
  readonly jobId: string
  readonly model: string
  /** Upper bound for capped input spend, or null if unavailable. */
  readonly promptTokens: number | null
  readonly maxOutputTokens: number
}

export interface BudgetUsage {
  readonly runId: string
  readonly jobId: string
  readonly model: string
  readonly inputTokens: number
  readonly outputTokens: number
}

export interface BudgetBlock {
  readonly id: number
  readonly type: 'budget'
  readonly binding: LimitScope | 'tariff' | 'input'
  readonly reason: string
}

export type BudgetDecision =
  | { readonly allowed: true; readonly worstCase: number }
  | { readonly allowed: false; readonly block: BudgetBlock }

/** The Budget Control contract consumed by the model proxy. */
export interface Budget {
  requiresInputBound(model: string): boolean
  check(request: BudgetRequest): BudgetDecision
  record(usage: BudgetUsage): number
}

export interface BudgetDeps {
  readonly db: Db
  readonly now?: () => Date
  /** Called once per newly placed `budget` block (e.g. to post the thread message). */
  readonly onBlock?: (block: BudgetBlock) => void
}

type Keys = Record<LimitScope, string>

const keysFor = (runId: string, jobId: string, at: Date): Keys => ({
  run: runId,
  job: jobId,
  day: dayKey(at),
})

function totalsFor(db: Db, k: Keys): Totals {
  const get = db.prepare('SELECT spent_micro AS s FROM budget_ledger WHERE scope = ? AND key = ?')
  const spent = (scope: LimitScope): number =>
    (get.get(scope, k[scope]) as { s: number } | undefined)?.s ?? 0
  return { run: spent('run'), job: spent('job'), day: spent('day') }
}

/** Place (or reuse the active) `budget` block; `fresh` is true only for a newly inserted one. */
function placeBlock(
  db: Db,
  { scope, binding, reason }: { scope: string; binding: BudgetBlock['binding']; reason: string },
  at: Date,
): { block: BudgetBlock; fresh: boolean } {
  const active = db
    .prepare(`SELECT id FROM blocks WHERE type = 'budget' AND scope = ? AND cleared_at IS NULL`)
    .get(scope) as { id: number } | undefined
  const id =
    active?.id ??
    Number(
      db
        .prepare(`INSERT INTO blocks (type, scope, reason, day) VALUES ('budget', ?, ?, ?)`)
        .run(scope, reason, dayKey(at)).lastInsertRowid,
    )
  return { block: { id, type: 'budget', binding, reason }, fresh: !active }
}

/** Managed Agents runs its own model loop. No finite cap can cover it. */
export function managedBudgetBlock(db: Db, runId: string): BudgetBlock | undefined {
  return db.transaction(() => {
    const at = new Date()
    sweepBudgetBlocks(db, at)
    const limits = getLimits(db)
    const binding = (['day', 'job', 'run'] as const).find(scope => limits[scope] !== undefined)
    if (!binding) return
    const reason = `Managed Agents cannot enforce the ${binding} budget limit`
    return placeBlock(db, { scope: `run:${runId}`, binding, reason }, at).block
  })()
}

function budgetCheck(db: Db, now: () => Date) {
  return db.transaction((req: BudgetRequest) => {
    const at = now()
    sweepBudgetBlocks(db, at)
    if (req.promptTokens === null) {
      const reason = `no reliable input token limit for model ${req.model}`
      const block = placeBlock(db, { scope: `run:${req.runId}`, binding: 'input', reason }, at)
      return { allowed: false, ...block } as const
    }
    const worst = worstCase(getTariff(db, req.model), req.promptTokens, req.maxOutputTokens)
    const keys = keysFor(req.runId, req.jobId, at)
    const totals = totalsFor(db, keys)
    const verdict = withinLimits(worst, totals, getLimits(db))
    if (verdict.ok && worst !== undefined) return { allowed: true, worstCase: worst } as const
    const binding = verdict.ok ? 'tariff' : verdict.binding
    const scope = binding === 'tariff' ? `model:${req.model}` : `${binding}:${keys[binding]}`
    const reason =
      binding === 'tariff'
        ? `no price for model ${req.model}`
        : `${binding} budget limit would be exceeded`
    return { allowed: false, ...placeBlock(db, { scope, binding, reason }, at) } as const
  })
}

export function createBudget(deps: BudgetDeps): Budget {
  const { db } = deps
  const now = deps.now ?? (() => new Date())
  applyBudgetSchema(db)
  const checkRequest = budgetCheck(db, now)

  return {
    requiresInputBound(model) {
      return !!getTariff(db, model)?.inputMicroPerToken && Object.keys(getLimits(db)).length > 0
    },

    check(req) {
      const decision = checkRequest(req)
      if (decision.allowed) return decision
      if (decision.fresh) deps.onBlock?.(decision.block)
      return { allowed: false, block: decision.block }
    },

    record(usage) {
      const cost = worstCase(getTariff(db, usage.model), usage.inputTokens, usage.outputTokens)
      if (cost === undefined) throw new Error(`cannot price usage for model ${usage.model}`)
      const k = keysFor(usage.runId, usage.jobId, now())
      const add = db.prepare(
        `INSERT INTO budget_ledger (scope, key, spent_micro) VALUES (?, ?, ?)
         ON CONFLICT(scope, key) DO UPDATE SET spent_micro = spent_micro + excluded.spent_micro`,
      )
      db.transaction(() => {
        for (const scope of ['run', 'job', 'day'] as const) add.run(scope, k[scope], cost)
      })()
      return cost
    },
  }
}

export { applyBudgetSchema } from './schema.js'
export { setLimit, getLimits, setTariff, getTariff } from './config.js'
export { worstCase, withinLimits, type Tariff, type LimitScope, type Limits } from './arithmetic.js'
export { dayKey, sweepBudgetBlocks } from './reset.js'
export { budgetStatus, readBudgetLedger, threadBudgetStatus, type BudgetStatus } from './status.js'
