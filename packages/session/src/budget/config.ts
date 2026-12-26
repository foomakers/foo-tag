import type { BudgetStore, LimitScope, Limits, Tariff } from '@learnn/shared'

/** Operator-configured limit for a scope (micro-dollars). */
export function setLimit(store: BudgetStore, scope: LimitScope, limitMicro: number): Promise<void> {
  return store.setLimit(scope, limitMicro)
}

export function getLimits(store: BudgetStore): Promise<Limits> {
  return store.getLimits()
}

/** Operator-configured per-token price of a model (micro-dollars per token). */
export function setTariff(store: BudgetStore, model: string, tariff: Tariff): Promise<void> {
  return store.setTariff(model, tariff)
}

export function getTariff(
  store: BudgetStore,
  model: string,
  provider?: string,
): Promise<Tariff | undefined> {
  return store.getTariff(model, provider)
}
