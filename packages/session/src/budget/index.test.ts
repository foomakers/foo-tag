import { describe, it, expect } from 'vitest'
import { openTestDb } from '@learnn/shared/test-utils'
import { createBudget, setLimit, setTariff, budgetStatus, type BudgetBlock } from './index.js'

const T = new Date('2026-03-10T10:00:00Z')

function setup(limits: { run?: number; job?: number; day?: number } = {}) {
  const db = openTestDb()
  const blocks: BudgetBlock[] = []
  let clock = T
  const budget = createBudget({ db, now: () => clock, onBlock: b => blocks.push(b) })
  setTariff(db, 'm', { inputMicroPerToken: 3, outputMicroPerToken: 15 })
  for (const [scope, v] of Object.entries(limits)) setLimit(db, scope as 'run', v)
  return { db, budget, blocks, setClock: (d: Date) => (clock = d) }
}
const req = (promptTokens: number, maxOutputTokens: number, runId = 'r1', jobId = 'j1') => ({
  runId,
  jobId,
  model: 'm',
  promptTokens,
  maxOutputTokens,
})

describe('budget check/record (AC1, AC2)', () => {
  it('AC1: refuses, places a budget block and notifies once when worst-case exceeds a limit', () => {
    const { budget, blocks, db } = setup({ run: 100 })
    const d = budget.check(req(10, 10)) // 30 + 150 = 180 > 100
    expect(d.allowed).toBe(false)
    expect(blocks).toHaveLength(1)
    expect(blocks[0]).toMatchObject({ type: 'budget', binding: 'run' })
    budget.check(req(10, 10))
    expect(blocks).toHaveLength(1)
    expect(db.prepare(`SELECT count(*) AS n FROM blocks WHERE type='budget'`).get()).toEqual({
      n: 1,
    })
  })

  it('boundary: worst-case equal to the remaining limit is allowed, one over is blocked', () => {
    const { budget } = setup({ run: 180 })
    expect(budget.check(req(10, 10))).toEqual({ allowed: true, worstCase: 180 })
    expect(budget.check(req(11, 10, 'r2', 'j2')).allowed).toBe(false)
  })

  it('AC2: record adds the actual cost to run, job and day totals in micro-dollars', () => {
    const { budget, db } = setup({ run: 1000, job: 1000, day: 1000 })
    expect(
      budget.record({ runId: 'r1', jobId: 'j1', model: 'm', inputTokens: 10, outputTokens: 2 }),
    ).toBe(60)
    budget.record({ runId: 'r2', jobId: 'j1', model: 'm', inputTokens: 1, outputTokens: 0 })
    const s = budgetStatus(db, { runId: 'r1', jobId: 'j1', now: T })
    expect(s.used).toEqual({ run: 60, job: 63, day: 63 })
  })

  it('recorded spend counts against later checks on the shared job/day, not other runs', () => {
    const { budget } = setup({ job: 100 })
    budget.record({ runId: 'r1', jobId: 'j1', model: 'm', inputTokens: 30, outputTokens: 0 }) // 90
    expect(budget.check(req(4, 0, 'r2', 'j1')).allowed).toBe(false) // 12 > 10 left
    expect(budget.check(req(3, 0, 'r2', 'j1')).allowed).toBe(true)
    expect(budget.check(req(4, 0, 'r3', 'j2')).allowed).toBe(true)
  })

  it('fails closed on an unknown tariff and blocks', () => {
    const { budget, blocks } = setup({ run: 1_000_000 })
    const d = budget.check({ ...req(1, 1), model: 'unpriced' })
    expect(d.allowed).toBe(false)
    expect(blocks[0]?.binding).toBe('tariff')
  })

  it('record on an unpriced model throws rather than recording zero', () => {
    const { budget } = setup()
    expect(() =>
      budget.record({ runId: 'r', jobId: 'j', model: 'x', inputTokens: 1, outputTokens: 1 }),
    ).toThrow()
  })
})

describe('day rollover (AC3)', () => {
  it('rolls back the sweep if the same check cannot persist its new block', () => {
    const { db, budget, setClock } = setup({ day: 0 })
    expect(budget.check(req(1, 0)).allowed).toBe(false)
    setClock(new Date('2026-03-11T10:00:00Z'))
    db.exec(
      "CREATE TRIGGER reject_block BEFORE INSERT ON blocks BEGIN SELECT RAISE(ABORT, 'full'); END",
    )
    expect(() => budget.check(req(1, 0))).toThrow('full')
    expect(db.prepare('SELECT cleared_at FROM blocks').get()).toEqual({ cleared_at: null })
  })

  it('daily totals roll to the new Europe/Rome day; a run continues under the new day budget', () => {
    const { budget, db, setClock } = setup({ day: 100 })
    budget.record({ runId: 'r1', jobId: 'j1', model: 'm', inputTokens: 30, outputTokens: 0 })
    expect(budget.check(req(10, 0)).allowed).toBe(false)
    setClock(new Date('2026-03-11T10:00:00Z'))
    expect(budget.check(req(10, 0)).allowed).toBe(true)
    expect(
      budgetStatus(db, { runId: 'r1', jobId: 'j1', now: new Date('2026-03-11T10:00:00Z') }).used
        .day,
    ).toBe(0)
  })
})
