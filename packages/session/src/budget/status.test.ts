import { describe, it, expect } from 'vitest'
import {
  createBudget,
  setLimit,
  setTariff,
  budgetStatus,
  readBudgetLedger,
  threadBudgetStatus,
} from './index.js'
import { dayKey, providerMonthKey } from '@learnn/shared'
import { openTestDb, sessionStore } from '@learnn/storage-sqlite'

describe('budgetStatus (AC4)', () => {
  it('hides an unswept block at Rome midnight without clearing it', async () => {
    const db = openTestDb()
    const now = new Date('2026-03-10T22:59:59Z')
    const budget = createBudget({ store: sessionStore(db), now: () => now })
    const scope = { runId: 'r', jobId: 'j' }
    await budget.check({
      ...scope,
      model: 'unpriced',
      provider: 'anthropic',
      promptTokens: 1,
      maxOutputTokens: 1,
    })
    expect((await budgetStatus(sessionStore(db), { ...scope, now })).blocks).toHaveLength(1)
    const midnight = new Date('2026-03-10T23:00:00Z')
    expect((await budgetStatus(sessionStore(db), { ...scope, now: midnight })).blocks).toEqual([])
    expect(db.prepare('SELECT cleared_at FROM blocks').get()).toEqual({ cleared_at: null })
  })

  it('shows used per run/job/day, limits and active budget blocks, and mutates nothing', async () => {
    const db = openTestDb()
    const now = new Date('2026-03-10T10:00:00Z')
    const budget = createBudget({ store: sessionStore(db), now: () => now })
    await setTariff(sessionStore(db), 'm', { inputMicroPerToken: 1, outputMicroPerToken: 1 })
    await setLimit(sessionStore(db), 'run', 50)
    await budget.record({
      runId: 'r',
      jobId: 'j',
      model: 'm',
      provider: 'anthropic',
      inputTokens: 40,
      outputTokens: 0,
    })
    await budget.check({
      runId: 'r',
      jobId: 'j',
      model: 'm',
      provider: 'anthropic',
      promptTokens: 20,
      maxOutputTokens: 0,
    })
    const before = db.prepare('SELECT count(*) AS n FROM blocks').get()
    const s = await budgetStatus(sessionStore(db), { runId: 'r', jobId: 'j', now })
    expect(s.used).toEqual({ run: 40, job: 40, day: 40 })
    expect(s.limits).toEqual({ run: 50 })
    expect(s.blocks).toEqual([{ scope: 'run:r', reason: 'run budget limit would be exceeded' }])
    expect(db.prepare('SELECT count(*) AS n FROM blocks').get()).toEqual(before)
  })
})

describe('provider month in status', () => {
  async function capped() {
    const store = sessionStore(openTestDb())
    const now = new Date()
    await store.setProviderCap('openai', 100)
    const keys = { run: 't/e', job: 't', day: dayKey(now), month: providerMonthKey('openai', now) }
    await store.addSpend(keys, 60)
    await setTariff(store, 'gpt', { inputMicroPerToken: 1, outputMicroPerToken: 1 })
    const request = { runId: 't/e', jobId: 't', model: 'gpt', provider: 'openai' }
    await createBudget({ store }).check({ ...request, promptTokens: 41, maxOutputTokens: 0 })
    return store
  }

  it('a thread sees the cap, spend and block of its own provider only', async () => {
    const store = await capped()
    const own = await threadBudgetStatus(store, 't', { id: 'gpt', provider: 'openai' })
    expect(own.month).toEqual({ provider: 'openai', used: 60, cap: 100 })
    expect(own.blocks).toMatchObject([{ reason: expect.stringContaining('provider openai') }])
    const other = await threadBudgetStatus(store, 't', { id: 'claude', provider: 'anthropic' })
    expect(other.month).toBeUndefined()
    expect(other.blocks).toEqual([])
  })

  it('operators see every provider of the month', async () => {
    const ledger = await readBudgetLedger(await capped())
    expect(ledger).toMatchObject({
      available: true,
      value: { providers: [{ provider: 'openai', used: 60, cap: 100 }] },
    })
  })
})
