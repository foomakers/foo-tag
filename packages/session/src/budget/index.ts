import { worstCase, type LimitScope } from './arithmetic.js'
import { getLimits, getTariff } from './config.js'
import type { BudgetStore, PlacedBlock } from '@learnn/shared'
import { dayKey } from './reset.js'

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
  requiresInputBound(model: string): Promise<boolean>
  check(request: BudgetRequest): Promise<BudgetDecision>
  record(usage: BudgetUsage): Promise<number>
}

export interface BudgetDeps {
  readonly store: BudgetStore
  readonly now?: () => Date
  /** Called once per newly placed `budget` block (e.g. to post the thread message). */
  readonly onBlock?: (block: BudgetBlock) => void
}

const keysFor = (runId: string, jobId: string, at: Date): Record<LimitScope, string> => ({
  run: runId,
  job: jobId,
  day: dayKey(at),
})

/** Managed Agents runs its own model loop. No finite cap can cover it. */
export async function managedBudgetBlock(
  store: BudgetStore,
  runId: string,
): Promise<BudgetBlock | undefined> {
  const placed = await store.managedBlock(runId, new Date())
  return placed && toBlock(placed)
}

const toBlock = ({ id, binding, reason }: PlacedBlock): BudgetBlock => ({
  id,
  type: 'budget',
  binding,
  reason,
})

export function createBudget(deps: BudgetDeps): Budget {
  const { store } = deps
  const now = deps.now ?? (() => new Date())

  return {
    async requiresInputBound(model) {
      return (
        !!(await getTariff(store, model))?.inputMicroPerToken &&
        Object.keys(await getLimits(store)).length > 0
      )
    },

    async check(req) {
      const decision = await store.checkBudget(req, now())
      if (decision.allowed) return decision
      const block = toBlock(decision)
      if (decision.fresh) deps.onBlock?.(block)
      return { allowed: false, block }
    },

    async record(usage) {
      const cost = worstCase(
        await getTariff(store, usage.model),
        usage.inputTokens,
        usage.outputTokens,
      )
      if (cost === undefined) throw new Error(`cannot price usage for model ${usage.model}`)
      await store.addSpend(keysFor(usage.runId, usage.jobId, now()), cost)
      return cost
    },
  }
}

export { setLimit, getLimits, setTariff, getTariff } from './config.js'
export { worstCase, withinLimits, type Tariff, type LimitScope, type Limits } from './arithmetic.js'
export { dayKey, sweepBudgetBlocks } from './reset.js'
export { budgetStatus, readBudgetLedger, threadBudgetStatus, type BudgetStatus } from './status.js'
