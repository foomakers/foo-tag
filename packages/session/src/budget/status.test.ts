import { describe, it, expect } from 'vitest'
import { openTestDb } from '@learnn/shared/test-utils'
import { createBudget, setLimit, setTariff, budgetStatus } from './index.js'

describe('budgetStatus (AC4)', () => {
  it('hides an unswept block at Rome midnight without clearing it', () => {
    const db = openTestDb()
    const now = new Date('2026-03-10T22:59:59Z')
    const budget = createBudget({ db, now: () => now })
    const scope = { runId: 'r', jobId: 'j' }
    budget.check({ ...scope, model: 'unpriced', promptTokens: 1, maxOutputTokens: 1 })
    expect(budgetStatus(db, { ...scope, now }).blocks).toHaveLength(1)
    const midnight = new Date('2026-03-10T23:00:00Z')
    expect(budgetStatus(db, { ...scope, now: midnight }).blocks).toEqual([])
    expect(db.prepare('SELECT cleared_at FROM blocks').get()).toEqual({ cleared_at: null })
  })

  it('shows used per run/job/day, limits and active budget blocks, and mutates nothing', () => {
    const db = openTestDb()
    const now = new Date('2026-03-10T10:00:00Z')
    const budget = createBudget({ db, now: () => now })
    setTariff(db, 'm', { inputMicroPerToken: 1, outputMicroPerToken: 1 })
    setLimit(db, 'run', 50)
    budget.record({ runId: 'r', jobId: 'j', model: 'm', inputTokens: 40, outputTokens: 0 })
    budget.check({ runId: 'r', jobId: 'j', model: 'm', promptTokens: 20, maxOutputTokens: 0 })
    const before = db.prepare('SELECT count(*) AS n FROM blocks').get()
    const s = budgetStatus(db, { runId: 'r', jobId: 'j', now })
    expect(s.used).toEqual({ run: 40, job: 40, day: 40 })
    expect(s.limits).toEqual({ run: 50 })
    expect(s.blocks).toEqual([{ scope: 'run:r', reason: 'run budget limit would be exceeded' }])
    expect(db.prepare('SELECT count(*) AS n FROM blocks').get()).toEqual(before)
  })
})
