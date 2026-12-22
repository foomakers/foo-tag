import { describe, it, expect } from 'vitest'
import { getLimits, getTariff, setLimit, setTariff } from './config.js'
import { openTestDb, sessionStore } from '@learnn/storage-sqlite'

const fresh = () => sessionStore(openTestDb())

describe('budget config', () => {
  it('round-trips limits in micro-dollars and updates in place', async () => {
    const db = fresh()
    await setLimit(db, 'run', 5_000_000)
    await setLimit(db, 'day', 50_000_000)
    await setLimit(db, 'run', 6_000_000)
    expect(await getLimits(db)).toEqual({ run: 6_000_000, day: 50_000_000 })
  })
  it('round-trips tariffs; unknown model is undefined', async () => {
    const db = fresh()
    await setTariff(db, 'm1', { inputMicroPerToken: 3, outputMicroPerToken: 15 })
    expect(await getTariff(db, 'm1')).toEqual({ inputMicroPerToken: 3, outputMicroPerToken: 15 })
    expect(await getTariff(db, 'nope')).toBeUndefined()
  })
  it('rejects floats and negatives', async () => {
    const db = fresh()
    await expect(setLimit(db, 'run', 1.5)).rejects.toThrow()
    await expect(setLimit(db, 'run', -1)).rejects.toThrow()
    await expect(
      setTariff(db, 'm', { inputMicroPerToken: 0.5, outputMicroPerToken: 1 }),
    ).rejects.toThrow()
  })
})
