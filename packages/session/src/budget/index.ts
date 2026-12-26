import { worstCase, type LimitScope } from './arithmetic.js'
import { getLimits, getTariff } from './config.js'
import {
  providerMonthKey,
  subscriptionProviderId,
  type BudgetStore,
  type Logger,
  type PlacedBlock,
  type TokenUsage,
} from '@learnn/shared'
import { dayKey } from './reset.js'

export interface BudgetRequest {
  readonly runId: string
  readonly jobId: string
  readonly model: string
  /** Provider billed for `model`; `undefined` is refused. */
  readonly provider: string | undefined
  /** Upper bound for capped input spend, or null if unavailable. */
  readonly promptTokens: number | null
  readonly maxOutputTokens: number
}

export interface BudgetUsage extends TokenUsage {
  readonly runId: string
  readonly jobId: string
  readonly model: string
  readonly provider: string | undefined
  readonly settlementId?: string | undefined
  /** When the usage happened (epoch ms); default now. */
  readonly at?: number | undefined
}

export interface BudgetBlock {
  readonly id: number
  readonly type: 'budget'
  readonly binding: PlacedBlock['binding']
  readonly reason: string
}

export type BudgetDecision =
  | { readonly allowed: true; readonly worstCase: number }
  | { readonly allowed: false; readonly block: BudgetBlock }

/** The Budget Control contract consumed by the model proxy. */
export interface Budget {
  requiresInputBound(model: string, provider: string | undefined): Promise<boolean>
  check(request: BudgetRequest): Promise<BudgetDecision>
  record(usage: BudgetUsage): Promise<number>
}

export interface BudgetDeps {
  readonly store: BudgetStore
  readonly now?: () => Date
  readonly logger?: Pick<Logger, 'warn'>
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
  provider: string,
): Promise<BudgetBlock | undefined> {
  const placed = await store.managedBlock(runId, provider, new Date())
  return placed && toBlock(placed)
}

const toBlock = ({ id, binding, reason }: PlacedBlock): BudgetBlock => ({
  id,
  type: 'budget',
  binding,
  reason,
})

/** The 80% alert never fails the request: a failed write is logged and the next check retries. */
async function alertCap(deps: BudgetDeps, provider: string | undefined, at: Date) {
  if (provider === undefined || provider === subscriptionProviderId) return
  try {
    const alert = await deps.store.recordCapAlert(provider, at)
    if (alert) deps.logger?.warn({ event: 'budget.cap_alert', ...alert })
  } catch (error) {
    deps.logger?.warn({ event: 'budget.cap_alert.failed', provider, error: String(error) })
  }
}

export function createBudget(deps: BudgetDeps): Budget {
  const { store } = deps
  const now = deps.now ?? (() => new Date())

  return {
    async requiresInputBound(model, provider) {
      return (
        !!(await getTariff(store, model, provider))?.inputMicroPerToken &&
        (Object.keys(await getLimits(store)).length > 0 ||
          (provider !== undefined && provider in (await store.getProviderCaps())))
      )
    },

    async check(req) {
      const at = now()
      const decision = await store.checkBudget(req, at)
      await alertCap(deps, req.provider, at)
      if (decision.allowed) return decision
      const block = toBlock(decision)
      if (decision.fresh) deps.onBlock?.(block)
      return { allowed: false, block }
    },

    async record(usage) {
      const { provider } = usage
      if (provider === undefined) throw new Error(`no provider for model ${usage.model}`)
      const at = usage.at === undefined ? now() : new Date(usage.at)
      const cost = worstCase(
        await getTariff(store, usage.model, provider),
        usage.inputTokens,
        usage.outputTokens,
      )
      if (cost === undefined) throw new Error(`cannot price usage for model ${usage.model}`)
      await store.addSpend(
        {
          ...keysFor(usage.runId, usage.jobId, at),
          month: providerMonthKey(provider, at),
          settlementId: usage.settlementId,
        },
        cost,
        provider === subscriptionProviderId ? usage : undefined,
      )
      await alertCap(deps, provider, at)
      return cost
    },
  }
}

export { setLimit, getLimits, setTariff, getTariff } from './config.js'
export { worstCase, withinLimits, type Tariff, type LimitScope, type Limits } from './arithmetic.js'
export { dayKey, sweepBudgetBlocks } from './reset.js'
export { budgetStatus, readBudgetLedger, threadBudgetStatus, type BudgetStatus } from './status.js'
