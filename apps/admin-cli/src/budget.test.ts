import { describe, it, expect } from 'vitest'
import { getLimits, getTariff } from '@learnn/session'
import { runBudgetCommand } from './budget.js'
import { openTestDb, sessionStore } from '@learnn/storage-sqlite'

describe('admin CLI budget', () => {
  it('sets limits and tariffs and persists them in micro-dollars', async () => {
    const db = openTestDb()
    await runBudgetCommand(sessionStore(db), ['set-limit', 'day', '50000000'])
    await runBudgetCommand(sessionStore(db), ['set-tariff', 'claude', '3', '15'])
    expect(await getLimits(sessionStore(db))).toEqual({ day: 50_000_000 })
    expect(await getTariff(sessionStore(db), 'claude')).toEqual({
      inputMicroPerToken: 3,
      outputMicroPerToken: 15,
    })
    expect(await runBudgetCommand(sessionStore(db), ['show'])).toBe('{"day":50000000}')
  })
  it('rejects floats, unknown scopes and unknown commands', async () => {
    const db = openTestDb()
    await expect(runBudgetCommand(sessionStore(db), ['set-limit', 'run', '1.5'])).rejects.toThrow(
      'not an integer',
    )
    await expect(runBudgetCommand(sessionStore(db), ['set-limit', 'week', '1'])).rejects.toThrow(
      'usage',
    )
    await expect(runBudgetCommand(sessionStore(db), ['nope'])).rejects.toThrow('usage')
  })
})
