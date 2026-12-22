import { describe, expect, it } from 'vitest'
import { readBudgetConsumption, readRunCounts } from './runs.js'
import { openTestDb, sessionStore } from '@learnn/storage-sqlite'

describe('run read helpers', () => {
  it('unavailable when no runs table', async () => {
    const db = openTestDb()
    expect(await readRunCounts(sessionStore(db))).toEqual({ available: false })
    expect(await readBudgetConsumption(sessionStore(db))).toEqual({ available: false })
  })
  it('counts active/blocked and sums budget', async () => {
    const db = openTestDb()
    db.exec('CREATE TABLE runs (status TEXT NOT NULL, cost_usd REAL NOT NULL)')
    db.exec(`INSERT INTO runs VALUES ('running', 1), ('running', 2), ('blocked', 0.5), ('done', 1)`)
    expect(await readRunCounts(sessionStore(db))).toEqual({
      available: true,
      value: { active: 2, blocked: 1 },
    })
    expect(await readBudgetConsumption(sessionStore(db))).toEqual({ available: true, value: 4.5 })
  })
  it('budget unavailable when runs has no cost column', async () => {
    const db = openTestDb()
    db.exec('CREATE TABLE runs (status TEXT NOT NULL)')
    expect(await readBudgetConsumption(sessionStore(db))).toEqual({ available: false })
    expect((await readRunCounts(sessionStore(db))).available).toBe(true)
  })
})
