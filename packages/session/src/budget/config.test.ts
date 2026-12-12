import { describe, it, expect } from 'vitest'
import { openTestDb } from '@learnn/shared/test-utils'
import { applyBudgetSchema } from './schema.js'
import { getLimits, getTariff, setLimit, setTariff } from './config.js'

const fresh = () => {
  const db = openTestDb()
  applyBudgetSchema(db)
  return db
}

describe('budget config', () => {
  it('round-trips limits in micro-dollars and updates in place', () => {
    const db = fresh()
    setLimit(db, 'run', 5_000_000)
    setLimit(db, 'day', 50_000_000)
    setLimit(db, 'run', 6_000_000)
    expect(getLimits(db)).toEqual({ run: 6_000_000, day: 50_000_000 })
  })
  it('round-trips tariffs; unknown model is undefined', () => {
    const db = fresh()
    setTariff(db, 'm1', { inputMicroPerToken: 3, outputMicroPerToken: 15 })
    expect(getTariff(db, 'm1')).toEqual({ inputMicroPerToken: 3, outputMicroPerToken: 15 })
    expect(getTariff(db, 'nope')).toBeUndefined()
  })
  it('rejects floats and negatives', () => {
    const db = fresh()
    expect(() => setLimit(db, 'run', 1.5)).toThrow()
    expect(() => setLimit(db, 'run', -1)).toThrow()
    expect(() => setTariff(db, 'm', { inputMicroPerToken: 0.5, outputMicroPerToken: 1 })).toThrow()
  })
})
