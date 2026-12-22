import { dayKey, type BudgetStore } from '@learnn/shared'

export { dayKey }

/**
 * Clear active `budget` blocks placed on an earlier Europe/Rome day. Every other
 * block type is untouched. Returns the number of blocks cleared.
 */
export function sweepBudgetBlocks(store: BudgetStore, now: Date): Promise<number> {
  return store.sweepBlocks(now)
}
