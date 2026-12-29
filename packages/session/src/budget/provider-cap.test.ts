import { describe, it, expect } from 'vitest'
import type { BudgetStore } from '@learnn/shared'
import { openTestDb, sessionStore } from '@learnn/storage-sqlite'
import { createBudget, managedBudgetBlock, setLimit, setTariff } from './index.js'

const scope = { runId: 'r1', jobId: 'j1', model: 'm' }
const anthropic = { ...scope, provider: 'anthropic' }
const lastSecond = new Date('2026-12-31T22:59:59Z')
const midnight = new Date('2026-12-31T23:00:00Z')

async function setup(cap?: number, over: Partial<BudgetStore> = {}) {
  const store = { ...sessionStore(openTestDb()), ...over }
  const logs: Record<string, unknown>[] = []
  let clock = lastSecond
  const budget = createBudget({
    store,
    now: () => clock,
    logger: { warn: (entry: object) => void logs.push({ ...entry }) },
  })
  await setTariff(store, 'm', { inputMicroPerToken: 1, outputMicroPerToken: 1 })
  if (cap !== undefined) await store.setProviderCap('anthropic', cap)
  return {
    store,
    budget,
    logs,
    spend: (cost: number, provider = 'anthropic') =>
      budget.record({ ...scope, provider, inputTokens: cost, outputTokens: 0 }),
    ask: (cost: number, provider: string | undefined = 'anthropic') =>
      budget.check({ ...scope, provider, promptTokens: cost, maxOutputTokens: 0 }),
    setClock: (at: Date) => (clock = at),
  }
}

describe('80% alert (AC1)', () => {
  it('records and logs one alert when the month spend crosses 80% of the cap', async () => {
    const { store, spend, logs } = await setup(100)
    await spend(79)
    expect(logs).toEqual([])
    await spend(1)
    await spend(10)
    const alert = {
      provider: 'anthropic',
      month: '2026-12',
      spentMicro: 80,
      capMicro: 100,
      at: lastSecond.toISOString(),
    }
    expect(logs).toEqual([{ event: 'budget.cap_alert', ...alert }])
    expect(await store.capAlerts('2026-12')).toEqual([alert])
  })

  it('alerts on the next check when the cap is lowered below the spend', async () => {
    const { store, spend, ask, logs } = await setup(1000)
    await spend(90)
    expect(logs).toEqual([])
    await store.setProviderCap('anthropic', 100)
    expect((await ask(50)).allowed).toBe(false)
    expect(logs).toMatchObject([{ event: 'budget.cap_alert', spentMicro: 90, capMicro: 100 }])
  })

  it('never alerts for an uncapped provider', async () => {
    const { store, spend, logs } = await setup(100)
    await spend(500, 'openai')
    expect(logs).toEqual([])
    expect(await store.capAlerts('2026-12')).toEqual([])
  })

  it('keeps the recorded usage and the answer when the alert cannot be written', async () => {
    const { store, spend, ask, logs } = await setup(100, {
      recordCapAlert: async () => Promise.reject(new Error('full')),
    })
    await expect(spend(90)).resolves.toBe(90)
    expect((await ask(10)).allowed).toBe(true)
    expect(await store.providerMonths('2026-12')).toMatchObject([{ used: 90 }])
    expect(logs).toMatchObject([
      { event: 'budget.cap_alert.failed' },
      { event: 'budget.cap_alert.failed' },
    ])
  })
})

describe('monthly cap refusal (AC2, AC4)', () => {
  it('allows an exact fit, then names the provider and the reset date', async () => {
    const { spend, ask } = await setup(100)
    await spend(80)
    expect((await ask(20)).allowed).toBe(true)
    expect(await ask(21)).toMatchObject({
      allowed: false,
      block: {
        binding: 'month',
        reason:
          'monthly cap for provider anthropic would be exceeded, resets on 2027-01-01 (Europe/Rome)',
      },
    })
  })

  it('still applies the day limit and leaves other providers alone', async () => {
    const { store, ask } = await setup(100)
    expect((await ask(101, 'openai')).allowed).toBe(true)
    await setLimit(store, 'day', 10)
    expect(await ask(11)).toMatchObject({ allowed: false, block: { binding: 'day' } })
  })

  it('refuses a model without a provider and never bills one', async () => {
    const { budget } = await setup()
    const unmapped = { ...scope, provider: undefined }
    expect(await budget.check({ ...unmapped, promptTokens: 1, maxOutputTokens: 0 })).toMatchObject({
      allowed: false,
      block: { binding: 'provider' },
    })
    await expect(budget.record({ ...unmapped, inputTokens: 1, outputTokens: 0 })).rejects.toThrow(
      'no provider',
    )
  })

  it('needs the full input bound only when a limit or the own provider cap is set', async () => {
    const { store, budget } = await setup()
    await store.setProviderCap('openai', 100)
    expect(await budget.requiresInputBound('m', 'anthropic')).toBe(false)
    expect(await budget.requiresInputBound('m', 'openai')).toBe(true)
    await setLimit(store, 'day', 10)
    expect(await budget.requiresInputBound('m', 'anthropic')).toBe(true)
    expect(await budget.requiresInputBound('unpriced', 'openai')).toBe(false)
  })

  it('blocks Managed Agents for its own capped provider', async () => {
    const { store } = await setup()
    await store.setProviderCap('openai', 100)
    expect(await managedBudgetBlock(store, 'r1', 'anthropic')).toBeUndefined()
    expect(await managedBudgetBlock(store, 'r1', 'openai')).toMatchObject({
      type: 'budget',
      binding: 'month',
      reason: 'Managed Agents cannot enforce the monthly cap for provider openai',
    })
  })
})

describe('Rome month change (AC3)', () => {
  it('starts at zero on the 1st at 00:00 and alerts again', async () => {
    const { store, budget, spend, ask, setClock, logs } = await setup(100)
    await spend(100)
    expect((await ask(1)).allowed).toBe(false)
    setClock(midnight)
    expect((await ask(100)).allowed).toBe(true)
    expect(await store.activeBlocks('2027-01-01')).toEqual([])
    await budget.record({ ...anthropic, inputTokens: 80, outputTokens: 0 })
    expect(logs.map(l => l['month'])).toEqual(['2026-12', '2027-01'])
  })
})
