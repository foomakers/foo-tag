import { describe, it, expect } from 'vitest'
import { openTestDb } from '@learnn/shared/test-utils'
import { getLimits, getTariff } from '@learnn/session'
import { runBudgetCommand } from './budget.js'

describe('admin CLI budget', () => {
  it('sets limits and tariffs and persists them in micro-dollars', () => {
    const db = openTestDb()
    runBudgetCommand(db, ['set-limit', 'day', '50000000'])
    runBudgetCommand(db, ['set-tariff', 'claude', '3', '15'])
    expect(getLimits(db)).toEqual({ day: 50_000_000 })
    expect(getTariff(db, 'claude')).toEqual({ inputMicroPerToken: 3, outputMicroPerToken: 15 })
    expect(runBudgetCommand(db, ['show'])).toBe('{"day":50000000}')
  })
  it('rejects floats, unknown scopes and unknown commands', () => {
    const db = openTestDb()
    expect(() => runBudgetCommand(db, ['set-limit', 'run', '1.5'])).toThrow('not an integer')
    expect(() => runBudgetCommand(db, ['set-limit', 'week', '1'])).toThrow('usage')
    expect(() => runBudgetCommand(db, ['nope'])).toThrow('usage')
  })
})
