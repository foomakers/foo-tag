import { type InputCandidate } from '@learnn/shared'
import { describe, it, expect } from 'vitest'
import { openTestDb, SqliteInputStore } from '@learnn/storage-sqlite'

const delivery: InputCandidate = {
  teamId: 'T1',
  channelId: 'C_LEARNN_TAG',
  eventId: 'Ev1',
  threadTs: '1700000000.0001',
  text: 'hey help',
}

/**
 * Contract: a duplicate delivery of the same (team, channel, event) collapses to
 * exactly one registered input, even across separate store instances (a service
 * restart between the first delivery and the retry), against the real schema.
 */
describe('input dedup contract', () => {
  it('registers one input for a first delivery and its retry', async () => {
    const db = openTestDb()
    const first = new SqliteInputStore(db)
    expect((await first.register(delivery)).isNew).toBe(true)

    const afterRestart = new SqliteInputStore(db)
    expect((await afterRestart.register(delivery)).isNew).toBe(false)
    expect(await afterRestart.count()).toBe(1)
    db.close()
  })

  it('keeps distinct events as distinct inputs', async () => {
    const db = openTestDb()
    const store = new SqliteInputStore(db)
    await store.register(delivery)
    await store.register({ ...delivery, eventId: 'Ev2' })
    expect(await store.count()).toBe(2)
    db.close()
  })
})
