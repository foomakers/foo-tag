import { describe, expect, it } from 'vitest'
import type { SessionStore, StorageFactory } from './index.js'

const fresh = async (factory: StorageFactory): Promise<SessionStore> =>
  (await factory()).ports.session

const keys = { run: 'r1', job: 'j1', day: '2026-12-21', month: '2026-12:anthropic' }
const job = (n: number) => `{"n":${n}}`

function budgetTests(factory: StorageFactory): void {
  it('idempotent claim: of N parallel checks blocking one scope exactly one is fresh', async () => {
    const store = await fresh(factory)
    const at = new Date('2026-12-21T10:00:00Z')
    const req = {
      runId: 'r1',
      jobId: 'j1',
      model: 'm',
      provider: 'anthropic',
      promptTokens: null,
      maxOutputTokens: 1,
    }
    const checks = await Promise.all(Array.from({ length: 8 }, () => store.checkBudget(req, at)))
    const blocked = checks.flatMap(c => (c.allowed ? [] : [c]))
    expect(blocked).toHaveLength(8)
    expect(blocked.filter(c => c.fresh)).toHaveLength(1)
    expect(new Set(blocked.map(c => c.id)).size).toBe(1)
    expect(await store.activeBlocks('2026-12-21')).toHaveLength(1)
  })

  it('addSpend is all-or-nothing and parallel spends never lose an increment', async () => {
    const store = await fresh(factory)
    await Promise.all(Array.from({ length: 20 }, () => store.addSpend(keys, 5)))
    expect(await store.spent(keys)).toEqual({ run: 100, job: 100, day: 100 })
    await expect(store.addSpend(keys, Number.NaN)).rejects.toThrow()
    expect(await store.spent(keys)).toEqual({ run: 100, job: 100, day: 100 })
  })

  it('sweepBlocks clears only budget blocks of earlier days', async () => {
    const store = await fresh(factory)
    const req = {
      runId: 'r1',
      jobId: 'j1',
      model: 'm',
      provider: 'anthropic',
      promptTokens: null,
      maxOutputTokens: 1,
    }
    await store.checkBudget(req, new Date('2026-12-20T10:00:00Z'))
    expect(await store.activeBlocks('2026-12-20')).toHaveLength(1)
    expect(await store.sweepBlocks(new Date('2026-12-21T10:00:00Z'))).toBe(1)
    expect(await store.activeBlocks('2026-12-20')).toEqual([])
    const again = await store.checkBudget(req, new Date('2026-12-21T10:00:00Z'))
    expect(again.allowed === false && again.fresh).toBe(true)
  })
}

function budgetConfigTests(factory: StorageFactory): void {
  it('stores limits and tariffs by scope and model', async () => {
    const store = await fresh(factory)
    await store.setLimit('day', 10)
    await store.setLimit('day', 20)
    expect(await store.getLimits()).toEqual({ day: 20 })
    expect(await store.getTariff('m')).toBeUndefined()
    await store.setTariff('m', { inputMicroPerToken: 1, outputMicroPerToken: 2 })
    expect(await store.getTariff('m')).toEqual({ inputMicroPerToken: 1, outputMicroPerToken: 2 })
  })
}

/** A priced model: one micro-dollar per prompt token, so `cost` is the worst case. */
const spend = (cost: number, provider: string | undefined = 'anthropic') => ({
  runId: 'r1',
  jobId: 'j1',
  model: 'm',
  provider,
  promptTokens: cost,
  maxOutputTokens: 0,
})

async function capped(factory: StorageFactory, cap?: number): Promise<SessionStore> {
  const store = await fresh(factory)
  await store.setTariff('m', { inputMicroPerToken: 1, outputMicroPerToken: 1 })
  if (cap !== undefined) await store.setProviderCap('anthropic', cap)
  return store
}

const december = new Date('2026-12-21T10:00:00Z')
const reason =
  'monthly cap for provider anthropic would be exceeded, resets on 2027-01-01 (Europe/Rome)'

function subscriptionUsageTests(factory: StorageFactory): void {
  it('counts subscription tokens once per settlement at zero spend (#170)', async () => {
    const store = await fresh(factory)
    const first = { ...keys, month: '2026-12:opencode-go', settlementId: 'generation-1' }
    const usage = { inputTokens: 10, outputTokens: 2 }
    await store.addSpend(first, 0, usage)
    await store.addSpend(first, 0, usage)
    await store.addSpend({ ...first, settlementId: 'generation-2' }, 0, {
      inputTokens: 3,
      outputTokens: 5,
    })
    expect(await store.spent(keys)).toEqual({ run: 0, job: 0, day: 0 })
    expect(await store.providerMonths('2026-12')).toEqual([
      { provider: 'opencode-go', used: 0, inputTokens: 13, outputTokens: 7 },
    ])
  })
}

function providerCapTests(factory: StorageFactory): void {
  it('deduplicates a retried settlement across all four ledger rows', async () => {
    const store = await fresh(factory)
    const spend = { ...keys, settlementId: 'generation-1' }
    const nextGeneration = { ...spend, settlementId: 'generation-2' }
    await store.addSpend(spend, 5)
    await store.addSpend(spend, 5)
    await store.addSpend({ ...spend, day: '2027-01-01', month: '2027-01:anthropic' }, 5)
    await store.addSpend(nextGeneration, 3)
    expect(await store.spent(keys)).toEqual({ run: 8, job: 8, day: 8 })
    expect(await store.providerMonths('2026-12')).toEqual([{ provider: 'anthropic', used: 8 }])
    expect(await store.providerMonths('2027-01')).toEqual([])
  })

  it('stores, replaces and removes a cap per provider', async () => {
    const store = await fresh(factory)
    expect(await store.getProviderCaps()).toEqual({})
    await store.setProviderCap('anthropic', 10)
    await store.setProviderCap('anthropic', 20)
    await store.setProviderCap('openai', 5)
    expect(await store.getProviderCaps()).toEqual({ anthropic: 20, openai: 5 })
    await store.setProviderCap('anthropic', undefined)
    expect(await store.getProviderCaps()).toEqual({ openai: 5 })
    await expect(store.setProviderCap('openai', 1.5)).rejects.toThrow()
    expect(await store.getLimits()).toEqual({})
  })

  it('bills the provider month with the run, job and day, all or nothing', async () => {
    const store = await capped(factory, 500)
    await store.setProviderCap('openai', 7)
    await Promise.all(Array.from({ length: 10 }, () => store.addSpend(keys, 5)))
    await store.addSpend({ ...keys, month: '2026-12:openrouter' }, 3)
    await store.addSpend({ ...keys, month: '2026-11:anthropic' }, 9)
    await expect(store.addSpend(keys, Number.NaN)).rejects.toThrow()
    expect(await store.spent(keys)).toEqual({ run: 62, job: 62, day: 62 })
    expect(await store.providerMonths('2026-12')).toEqual([
      { provider: 'anthropic', used: 50, cap: 500 },
      { provider: 'openai', used: 0, cap: 7 },
      { provider: 'openrouter', used: 3 },
    ])
  })
}

function providerCheckTests(factory: StorageFactory): void {
  it('allows a request that exactly reaches the cap and refuses one over it', async () => {
    const store = await capped(factory, 100)
    await store.addSpend(keys, 80)
    expect(await store.checkBudget(spend(20), december)).toEqual({ allowed: true, worstCase: 20 })
    expect(await store.checkBudget(spend(21), december)).toMatchObject({
      allowed: false,
      binding: 'month',
      reason,
      fresh: true,
    })
    expect(await store.activeBlocks('2026-12-21')).toEqual([
      { scope: 'month:2026-12:anthropic', reason },
    ])
  })

  it('leaves other providers alone and applies a changed cap on the next check', async () => {
    const store = await capped(factory, 10)
    expect((await store.checkBudget(spend(11, 'openai'), december)).allowed).toBe(true)
    expect((await store.checkBudget(spend(11), december)).allowed).toBe(false)
    await store.setProviderCap('anthropic', 11)
    expect((await store.checkBudget(spend(11), december)).allowed).toBe(true)
    await store.setProviderCap('anthropic', 10)
    expect((await store.checkBudget(spend(11), december)).allowed).toBe(false)
    await store.setProviderCap('anthropic', undefined)
    expect((await store.checkBudget(spend(11), december)).allowed).toBe(true)
  })

  it('refuses a model without a provider, capped or not', async () => {
    const store = await capped(factory)
    const request = { ...spend(1), provider: undefined }
    expect(await store.checkBudget(request, december)).toMatchObject({
      allowed: false,
      binding: 'provider',
      reason: 'no provider for model m',
    })
    expect(await store.activeBlocks('2026-12-21')).toMatchObject([{ scope: 'model:m' }])
  })
}

function capPrecedenceTests(factory: StorageFactory): void {
  it('still refuses on the day limit under the cap', async () => {
    const store = await capped(factory, 100)
    await store.setLimit('day', 10)
    expect(await store.checkBudget(spend(11), december)).toMatchObject({ binding: 'day' })
  })

  it('refuses on the exceeded cap even when the day limit is tighter', async () => {
    const store = await capped(factory, 100)
    await store.setLimit('day', 10)
    await store.addSpend({ ...keys, day: '2026-12-20' }, 90)
    await store.addSpend(keys, 9)
    expect(await store.checkBudget(spend(5), december)).toMatchObject({ binding: 'month', reason })
  })
}

function monthBlockTests(factory: StorageFactory): void {
  it('keeps a month block through daily sweeps and clears it when the month changes', async () => {
    const store = await capped(factory, 0)
    const first = await store.checkBudget(spend(1), december)
    await store.setLimit('day', 0)
    await store.setProviderCap('anthropic', undefined)
    await store.checkBudget(spend(1), december)
    expect(await store.activeBlocks('2026-12-21')).toHaveLength(2)

    // 31 December 23:59:59 in Rome: only the day block of the 21st is stale.
    const lastSecond = new Date('2026-12-31T22:59:59Z')
    expect(await store.sweepBlocks(lastSecond)).toBe(1)
    expect(await store.activeBlocks('2026-12-31')).toEqual([
      { scope: 'month:2026-12:anthropic', reason },
    ])
    await store.setProviderCap('anthropic', 0)
    await store.setLimit('day', 100)
    const again = await store.checkBudget(spend(1), lastSecond)
    expect(again).toMatchObject({ binding: 'month', fresh: false })
    expect(!first.allowed && !again.allowed && again.id === first.id).toBe(true)

    const midnight = new Date('2026-12-31T23:00:00Z')
    expect(await store.activeBlocks('2027-01-01')).toEqual([])
    expect(await store.sweepBlocks(midnight)).toBe(1)
    expect(await store.sweepBlocks(midnight)).toBe(0)
  })

  it('starts the new Rome month at zero and clears the old block in the same check', async () => {
    const store = await capped(factory, 100)
    await store.addSpend({ ...keys, day: '2026-12-31' }, 100)
    const lastSecond = new Date('2026-12-31T22:59:59Z')
    const midnight = new Date('2026-12-31T23:00:00Z')
    expect((await store.checkBudget(spend(1), lastSecond)).allowed).toBe(false)
    expect((await store.checkBudget(spend(100), midnight)).allowed).toBe(true)
    expect(await store.activeBlocks('2026-12-31')).toEqual([])
    expect(await store.providerMonths('2027-01')).toEqual([
      { provider: 'anthropic', used: 0, cap: 100 },
    ])
    expect(await store.checkBudget(spend(101), midnight)).toMatchObject({ fresh: true })
  })
}

function managedCapTests(factory: StorageFactory): void {
  it('blocks Managed Agents only when its own provider is capped', async () => {
    const store = await capped(factory)
    await store.setProviderCap('openai', 10)
    expect(await store.managedBlock('r1', 'anthropic', december)).toBeUndefined()
    await store.setProviderCap('anthropic', 10)
    const block = {
      binding: 'month',
      reason: 'Managed Agents cannot enforce the monthly cap for provider anthropic',
    }
    expect(await store.managedBlock('r1', 'anthropic', december)).toMatchObject(block)
    expect(await store.activeBlocks('2026-12-21')).toMatchObject([{ scope: 'run:r1' }])
    await store.setLimit('run', 10)
    expect(await store.managedBlock('r2', 'anthropic', december)).toMatchObject({
      binding: 'run',
      reason: 'Managed Agents cannot enforce the run budget limit',
    })
  })
}

function capAlertTests(factory: StorageFactory): void {
  it('records one alert per provider and month from 80% of the cap', async () => {
    const store = await capped(factory, 100)
    await store.setProviderCap('openai', 1000)
    await store.addSpend(keys, 79)
    await store.addSpend({ ...keys, month: '2026-12:openai' }, 79)
    expect(await store.recordCapAlert('anthropic', december)).toBeUndefined()
    await store.addSpend(keys, 1)
    const alert = {
      provider: 'anthropic',
      month: '2026-12',
      spentMicro: 80,
      capMicro: 100,
      at: december.toISOString(),
    }
    const claims = await Promise.all(
      Array.from({ length: 5 }, () => store.recordCapAlert('anthropic', december)),
    )
    expect(claims.filter(Boolean)).toEqual([alert])
    await store.addSpend(keys, 50)
    expect(await store.recordCapAlert('anthropic', december)).toBeUndefined()
    expect(await store.recordCapAlert('openai', december)).toBeUndefined()
    expect(await store.capAlerts('2026-12')).toEqual([alert])
  })

  it('alerts again in the next month, never without a cap', async () => {
    const store = await capped(factory, 100)
    const january = new Date('2027-01-05T10:00:00Z')
    await store.addSpend(keys, 90)
    await store.addSpend({ ...keys, month: '2027-01:anthropic' }, 90)
    await store.addSpend({ ...keys, month: '2026-12:openai' }, 90)
    expect(await store.recordCapAlert('openai', december)).toBeUndefined()
    expect(await store.recordCapAlert('anthropic', december)).toBeDefined()
    expect(await store.recordCapAlert('anthropic', january)).toMatchObject({ month: '2027-01' })
    expect(await store.capAlerts('2027-01')).toHaveLength(1)
  })
}

function admissionTests(factory: StorageFactory): void {
  it('orders the queue FIFO by seq, not by time', async () => {
    const store = await fresh(factory)
    const first = await store.enqueue('a', job(1))
    const second = await store.enqueue('b', job(2))
    expect([first.position, second.position]).toEqual([1, 2])
    expect(await store.queuedRefs()).toEqual(['a', 'b'])
    expect((await store.queueHead())?.ref).toBe('a')
    expect(await store.cancel('a')).toBe(true)
    expect(await store.cancel('a')).toBe(false)
    expect((await store.queueHead())?.ref).toBe('b')
  })

  it('handoff is conditional: of parallel handoffs of one job exactly one applies', async () => {
    const store = await fresh(factory)
    const { seq } = await store.enqueue('a', job(1))
    const applied = await Promise.all(
      Array.from({ length: 6 }, () => store.handoff(seq, { deferred: true })),
    )
    expect(applied.filter(Boolean)).toHaveLength(1)
    expect(await store.queuedCount()).toBe(0)
  })
}

function startTests(factory: StorageFactory): void {
  it('crash between handoff and open: a starting job returns to the queue with its seq', async () => {
    const store = await fresh(factory)
    await store.enqueue('a', job(1))
    const { seq } = await store.enqueue('b', job(2))
    await store.handoff((await store.queueHead())!.seq, { deferred: true })
    await store.restoreStarting()
    await store.restoreStarting()
    expect(await store.queuedRefs()).toEqual(['a', 'b'])
    expect((await store.queueHead())?.ref).toBe('a')
    expect(seq).toBeGreaterThan((await store.queueHead())!.seq)
  })

  it('an opened start stays blocked: it is never replayed, only reported', async () => {
    const store = await fresh(factory)
    const { seq } = await store.enqueue('a', job(1))
    await store.handoff(seq, { deferred: true })
    expect(await store.markOpening(seq)).toBe('opened')
    expect(await store.markOpening(seq)).toBe('gone')
    await store.restoreStarting()
    expect(await store.queuedCount()).toBe(0)
    expect(await store.unconfirmedStarts()).toEqual(['a'])
    await store.acknowledge('a')
    expect(await store.unconfirmedStarts()).toEqual([])
  })

  it('a refusal is persisted with the dequeue, or not at all', async () => {
    const store = await fresh(factory)
    const refusal = { ref: 'a', channelId: 'C1', threadTs: '1.1', text: 'no' }
    expect(await store.handoff(99, { deferred: false, refusal })).toBe(false)
    expect(await store.listRefusals()).toEqual([])
    const { seq } = await store.enqueue('a', job(1))
    expect(await store.handoff(seq, { deferred: false, refusal })).toBe(true)
    expect(await store.listRefusals()).toEqual([refusal])
    await store.deleteRefusal('a')
    expect(await store.listRefusals()).toEqual([])
  })
}

function pilotTests(factory: StorageFactory): void {
  it('counts pilot events once and records an answer only for a known mention', async () => {
    const store = await fresh(factory)
    await store.mention('e1')
    await store.mention('e1')
    await store.answered('e1')
    await store.answered('unknown')
    await store.completeJob('j')
    await store.useSkill('r', 's')
    expect(await store.pilotCounts()).toEqual({ jobs: 1, skills: 1, answers: 1, mentions: 1 })
  })

  it('the first timing sample of (correlation, kind) wins', async () => {
    const store = await fresh(factory)
    await Promise.all([
      store.captureTiming('c', 'ready', 10, 30),
      store.captureTiming('c', 'ready', 10, 90),
    ])
    expect(await store.timings()).toHaveLength(1)
  })
}

/** Session port contract: budget, admission queue, pilot counters. */
export function describeSessionContract(factory: StorageFactory): void {
  describe('session ports', () => {
    budgetTests(factory)
    budgetConfigTests(factory)
    subscriptionUsageTests(factory)
    providerCapTests(factory)
    providerCheckTests(factory)
    capPrecedenceTests(factory)
    monthBlockTests(factory)
    managedCapTests(factory)
    capAlertTests(factory)
    admissionTests(factory)
    startTests(factory)
    pilotTests(factory)
  })
}
