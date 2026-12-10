import { describe, expect, it } from 'vitest'
import { openTestDb } from '@learnn/shared/test-utils'
import { readBudgetConsumption, readRunCounts } from './runs.js'

describe('run read helpers', () => {
  it('unavailable when no runs table', () => {
    const db = openTestDb()
    expect(readRunCounts(db)).toEqual({ available: false })
    expect(readBudgetConsumption(db)).toEqual({ available: false })
  })
  it('counts active/blocked and sums budget', () => {
    const db = openTestDb()
    db.exec('CREATE TABLE runs (status TEXT NOT NULL, cost_usd REAL NOT NULL)')
    db.exec(`INSERT INTO runs VALUES ('running', 1), ('running', 2), ('blocked', 0.5), ('done', 1)`)
    expect(readRunCounts(db)).toEqual({ available: true, value: { active: 2, blocked: 1 } })
    expect(readBudgetConsumption(db)).toEqual({ available: true, value: 4.5 })
  })
  it('budget unavailable when runs has no cost column', () => {
    const db = openTestDb()
    db.exec('CREATE TABLE runs (status TEXT NOT NULL)')
    expect(readBudgetConsumption(db)).toEqual({ available: false })
    expect(readRunCounts(db).available).toBe(true)
  })
})
