import { describe, it, expect } from 'vitest'
import { createBudget, setLimit, setTariff, budgetStatus, type BudgetBlock } from './index.js'
import { openTestDb, sessionStore } from '@learnn/storage-sqlite'

const T = new Date('2026-03-10T10:00:00Z')

async function setup(limits: { run?: number; job?: number; day?: number } = {}) {
  const db = openTestDb()
  const blocks: BudgetBlock[] = []
  let clock = T
  const budget = createBudget({
    store: sessionStore(db),
    now: () => clock,
    onBlock: b => blocks.push(b),
  })
  await setTariff(sessionStore(db), 'm', { inputMicroPerToken: 3, outputMicroPerToken: 15 })
  for (const [scope, v] of Object.entries(limits))
    await setLimit(sessionStore(db), scope as 'run', v)
  return { db, budget, blocks, setClock: (d: Date) => (clock = d) }
}
const req = (promptTokens: number, maxOutputTokens: number, runId = 'r1', jobId = 'j1') => ({
  runId,
  jobId,
  model: 'm',
  provider: 'anthropic',
  promptTokens,
  maxOutputTokens,
})

describe('budget check/record (AC1, AC2)', () => {
  it('AC1: refuses, places a budget block and notifies once when worst-case exceeds a limit', async () => {
    const { budget, blocks, db } = await setup({ run: 100 })
    const d = await budget.check(req(10, 10)) // 30 + 150 = 180 > 100
    expect(d.allowed).toBe(false)
    expect(blocks).toHaveLength(1)
    expect(blocks[0]).toMatchObject({ type: 'budget', binding: 'run' })
    await budget.check(req(10, 10))
    expect(blocks).toHaveLength(1)
    expect(db.prepare(`SELECT count(*) AS n FROM blocks WHERE type='budget'`).get()).toEqual({
      n: 1,
    })
  })

  it('boundary: worst-case equal to the remaining limit is allowed, one over is blocked', async () => {
    const { budget } = await setup({ run: 180 })
    expect(await budget.check(req(10, 10))).toEqual({ allowed: true, worstCase: 180 })
    expect((await budget.check(req(11, 10, 'r2', 'j2'))).allowed).toBe(false)
  })

  it('AC2: record adds the actual cost to run, job and day totals in micro-dollars', async () => {
    const { budget, db } = await setup({ run: 1000, job: 1000, day: 1000 })
    expect(
      await budget.record({
        runId: 'r1',
        jobId: 'j1',
        model: 'm',
        provider: 'anthropic',
        inputTokens: 10,
        outputTokens: 2,
      }),
    ).toBe(60)
    await budget.record({
      runId: 'r2',
      jobId: 'j1',
      model: 'm',
      provider: 'anthropic',
      inputTokens: 1,
      outputTokens: 0,
    })
    const s = await budgetStatus(sessionStore(db), { runId: 'r1', jobId: 'j1', now: T })
    expect(s.used).toEqual({ run: 60, job: 63, day: 63 })
  })

  it('passes the settlement ID through to the usage ledger', async () => {
    const { budget, db } = await setup()
    const usage = {
      runId: 'r1',
      jobId: 'j1',
      model: 'm',
      provider: 'anthropic',
      inputTokens: 10,
      outputTokens: 2,
      settlementId: 'generation-1',
    }
    await budget.record(usage)
    await budget.record(usage)
    const s = await budgetStatus(sessionStore(db), { runId: 'r1', jobId: 'j1', now: T })
    expect(s.used).toEqual({ run: 60, job: 60, day: 60 })
  })

  it('charges replayed usage to the Rome day and month it was used in', async () => {
    const { budget, db, setClock } = await setup()
    const store = sessionStore(db)
    const usedAt = new Date('2026-12-31T22:59:00Z') // 23:59 in Rome
    const replayedAt = new Date('2026-12-31T23:05:00Z') // 00:05 on 1 January
    setClock(replayedAt)
    await budget.record({
      runId: 'r1',
      jobId: 'j1',
      model: 'm',
      provider: 'anthropic',
      inputTokens: 5,
      outputTokens: 0,
      settlementId: 'generation-1',
      at: usedAt.getTime(),
    })
    const dayUsed = async (now: Date) =>
      (await budgetStatus(store, { runId: 'r1', jobId: 'j1', now })).used.day
    expect(await dayUsed(usedAt)).toBe(15)
    expect(await dayUsed(replayedAt)).toBe(0)
    expect(await store.providerMonths('2026-12')).toEqual([{ provider: 'anthropic', used: 15 }])
    expect(await store.providerMonths('2027-01')).toEqual([])
  })

  it('recorded spend counts against later checks on the shared job/day, not other runs', async () => {
    const { budget } = await setup({ job: 100 })
    await budget.record({
      runId: 'r1',
      jobId: 'j1',
      model: 'm',
      provider: 'anthropic',
      inputTokens: 30,
      outputTokens: 0,
    }) // 90
    expect((await budget.check(req(4, 0, 'r2', 'j1'))).allowed).toBe(false) // 12 > 10 left
    expect((await budget.check(req(3, 0, 'r2', 'j1'))).allowed).toBe(true)
    expect((await budget.check(req(4, 0, 'r3', 'j2'))).allowed).toBe(true)
  })

  it('fails closed on an unknown tariff and blocks', async () => {
    const { budget, blocks } = await setup({ run: 1_000_000 })
    const d = await budget.check({ ...req(1, 1), model: 'unpriced' })
    expect(d.allowed).toBe(false)
    expect(blocks[0]?.binding).toBe('tariff')
  })

  it('record on an unpriced model throws rather than recording zero', async () => {
    const { budget } = await setup()
    await expect(
      budget.record({
        runId: 'r',
        jobId: 'j',
        model: 'x',
        provider: 'anthropic',
        inputTokens: 1,
        outputTokens: 1,
      }),
    ).rejects.toThrow()
  })
})

describe('day rollover (AC3)', () => {
  it('rolls back the sweep if the same check cannot persist its new block', async () => {
    const { db, budget, setClock } = await setup({ day: 0 })
    expect((await budget.check(req(1, 0))).allowed).toBe(false)
    setClock(new Date('2026-03-11T10:00:00Z'))
    db.exec(
      "CREATE TRIGGER reject_block BEFORE INSERT ON blocks BEGIN SELECT RAISE(ABORT, 'full'); END",
    )
    await expect(budget.check(req(1, 0))).rejects.toThrow('full')
    expect(db.prepare('SELECT cleared_at FROM blocks').get()).toEqual({ cleared_at: null })
  })

  it('daily totals roll to the new Europe/Rome day; a run continues under the new day budget', async () => {
    const { budget, db, setClock } = await setup({ day: 100 })
    await budget.record({
      runId: 'r1',
      jobId: 'j1',
      model: 'm',
      provider: 'anthropic',
      inputTokens: 30,
      outputTokens: 0,
    })
    expect((await budget.check(req(10, 0))).allowed).toBe(false)
    setClock(new Date('2026-03-11T10:00:00Z'))
    expect((await budget.check(req(10, 0))).allowed).toBe(true)
    expect(
      (
        await budgetStatus(sessionStore(db), {
          runId: 'r1',
          jobId: 'j1',
          now: new Date('2026-03-11T10:00:00Z'),
        })
      ).used.day,
    ).toBe(0)
  })
})
