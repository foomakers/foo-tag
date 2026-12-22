import { describe, expect, it } from 'vitest'
import type { SessionStore, StorageFactory } from './index.js'

const fresh = async (factory: StorageFactory): Promise<SessionStore> =>
  (await factory()).ports.session

const keys = { run: 'r1', job: 'j1', day: '2026-12-21' }
const job = (n: number) => `{"n":${n}}`

function budgetTests(factory: StorageFactory): void {
  it('idempotent claim: of N parallel checks blocking one scope exactly one is fresh', async () => {
    const store = await fresh(factory)
    const at = new Date('2026-12-21T10:00:00Z')
    const req = { runId: 'r1', jobId: 'j1', model: 'm', promptTokens: null, maxOutputTokens: 1 }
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
    const req = { runId: 'r1', jobId: 'j1', model: 'm', promptTokens: null, maxOutputTokens: 1 }
    await store.checkBudget(req, new Date('2026-12-20T10:00:00Z'))
    expect(await store.activeBlocks('2026-12-20')).toHaveLength(1)
    expect(await store.sweepBlocks(new Date('2026-12-21T10:00:00Z'))).toBe(1)
    expect(await store.activeBlocks('2026-12-20')).toEqual([])
    const again = await store.checkBudget(req, new Date('2026-12-21T10:00:00Z'))
    expect(again.allowed === false && again.fresh).toBe(true)
  })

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
    admissionTests(factory)
    startTests(factory)
    pilotTests(factory)
  })
}
