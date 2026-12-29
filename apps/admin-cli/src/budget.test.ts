import { describe, it, expect } from 'vitest'
import { getLimits, getTariff } from '@learnn/session'
import { runBudgetCommand } from './budget.js'
import { dayKey, providerMonthKey } from '@learnn/shared'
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
  it('sets, shows and removes a monthly cap per provider', async () => {
    const store = sessionStore(openTestDb())
    expect(await runBudgetCommand(store, ['set-cap', 'anthropic', '50000000'])).toBe(
      'anthropic monthly cap = 50000000 micro-dollars',
    )
    expect(await store.getProviderCaps()).toEqual({ anthropic: 50_000_000 })
    const now = new Date()
    const month = providerMonthKey('anthropic', now)
    await store.addSpend({ run: 'r', job: 'j', day: dayKey(now), month }, 7)
    expect(JSON.parse(await runBudgetCommand(store, ['show']))).toEqual({
      providers: [{ provider: 'anthropic', used: 7, cap: 50_000_000 }],
    })
    expect(await runBudgetCommand(store, ['unset-cap', 'anthropic'])).toBe(
      'anthropic monthly cap removed',
    )
    expect(await store.getProviderCaps()).toEqual({})
  })
  it('rejects a cap for an unknown provider, a float or a missing amount', async () => {
    const store = sessionStore(openTestDb())
    for (const argv of [
      ['set-cap', 'antropic', '1'],
      ['set-cap', 'anthropic'],
      ['unset-cap', 'antropic'],
      ['unset-cap'],
    ])
      await expect(runBudgetCommand(store, argv)).rejects.toThrow('usage')
    await expect(runBudgetCommand(store, ['set-cap', 'openai', '1.5'])).rejects.toThrow(
      'not an integer',
    )
    expect(await store.getProviderCaps()).toEqual({})
  })
})
