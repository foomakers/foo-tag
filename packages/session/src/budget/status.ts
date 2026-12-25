import {
  monthKey,
  providerMonthKey,
  type BudgetStore,
  type LimitScope,
  type ProviderMonth,
} from '@learnn/shared'
import { getLimits } from './config.js'
import { dayKey } from './reset.js'

export interface BudgetStatus {
  readonly used: Readonly<Record<LimitScope, number>>
  readonly limits: Readonly<Partial<Record<LimitScope, number>>>
  readonly blocks: readonly { readonly scope: string; readonly reason: string }[]
  /** The month spend and cap of the thread's provider, only when capped. */
  readonly month?: { readonly provider: string; readonly used: number; readonly cap: number }
}

/** Operators see all runs and jobs, but only today's daily total, blocks and this month's providers. */
export async function readBudgetLedger(store: BudgetStore, now = new Date()) {
  const day = dayKey(now)
  const ledger = await store.ledger(day)
  if (!ledger.available) return ledger
  const { usage, limits, blocks } = ledger.value
  const providers: readonly ProviderMonth[] = await store.providerMonths(monthKey(now))
  if (!usage.some(row => row.scope === 'day')) usage.push({ scope: 'day', key: day, used: 0 })
  return { available: true as const, value: { usage, limits, blocks, providers } }
}

/** Read-only projection for a specific run and job. */
export async function budgetStatus(
  store: BudgetStore,
  ctx: { runId: string; jobId: string; now: Date },
): Promise<BudgetStatus> {
  const keys = { run: ctx.runId, job: ctx.jobId, day: dayKey(ctx.now) }
  return {
    used: await store.spent(keys),
    limits: await getLimits(store),
    blocks: await store.activeBlocks(keys.day),
  }
}

/** A status command is free. Show the last billed event in this thread. */
export async function threadBudgetStatus(
  store: BudgetStore,
  jobId: string,
  model: { readonly id: string; readonly provider: string | undefined },
): Promise<BudgetStatus> {
  const prefix = `${jobId}/`
  const runId = await store.lastRunKey(prefix)
  const now = new Date()
  const status = await budgetStatus(store, { runId: runId ?? prefix, jobId, now })
  const { provider } = model
  const scopes = [`model:${model.id}`, `job:${jobId}`, `day:${dayKey(now)}`]
  if (provider !== undefined) scopes.push(`month:${providerMonthKey(provider, now)}`)
  const capped = (await store.providerMonths(monthKey(now))).find(
    row => row.provider === provider && row.cap !== undefined,
  )
  return {
    ...status,
    ...(capped?.cap !== undefined && {
      month: { provider: capped.provider, used: capped.used, cap: capped.cap },
    }),
    blocks: status.blocks.filter(
      ({ scope }) => scope.startsWith(`run:${prefix}`) || scopes.includes(scope),
    ),
  }
}
