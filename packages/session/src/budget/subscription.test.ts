import { openSqliteStorage } from '@learnn/storage-sqlite'
import { describe, expect, it, onTestFinished } from 'vitest'
import { createBudget } from './index.js'

const subscription = {
  id: 'opencode-go' as const,
  on: true,
  models: ['glm'],
  keyRef: 'provider/opencode-go:1',
  keyHint: 'abcd',
}
const scope = { runId: 'r1', jobId: 'j1', provider: subscription.id, model: 'glm' }
const usage = { ...scope, inputTokens: 10, outputTokens: 2, settlementId: 'generation-1' }

async function setup() {
  const { ports, close } = openSqliteStorage()
  onTestFinished(close)
  const { session: store, config } = ports
  const budget = createBudget({ store, now: () => new Date('2026-12-21T10:00:00Z') })
  await store.setTariff('glm', { inputMicroPerToken: 2, outputMicroPerToken: 3 })
  return { store, config, budget }
}

describe('subscription budget (#170)', () => {
  it('only requires the capped input bound for the paid route to the same model', async () => {
    const { config, store, budget } = await setup()
    await config.saveSubscription(subscription)
    await store.setLimit('day', 0)
    expect(await budget.requiresInputBound('glm', 'openrouter')).toBe(true)
    expect(await budget.requiresInputBound('glm', subscription.id)).toBe(false)
    expect(await budget.check({ ...scope, promptTokens: 10, maxOutputTokens: 100 })).toEqual({
      allowed: true,
      worstCase: 0,
    })
  })

  it('settles actual tokens once for an in-flight request after deactivation', async () => {
    const { config, store, budget } = await setup()
    await config.saveSubscription(subscription)
    await config.saveSubscription({ ...subscription, on: false })
    expect(await budget.record(usage)).toBe(0)
    expect(await budget.record(usage)).toBe(0)
    expect(await store.providerMonths('2026-12')).toEqual([
      { provider: subscription.id, used: 0, inputTokens: 10, outputTokens: 2 },
    ])
    expect(await store.spent({ run: 'r1', job: 'j1', day: '2026-12-21' })).toEqual({
      run: 0,
      job: 0,
      day: 0,
    })
  })

  it('refuses to settle an unpriced subscription against a paid model tariff', async () => {
    const { budget, store } = await setup()
    await expect(budget.record(usage)).rejects.toThrow('cannot price usage')
    expect(await store.providerMonths('2026-12')).toEqual([])
  })
})
