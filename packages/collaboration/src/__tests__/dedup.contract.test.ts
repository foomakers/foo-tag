import { describe, it, expect } from 'vitest'
import { openTestDb } from '@learnn/shared/test-utils'
import { SqliteInputStore, type InputCandidate } from '../input.js'

const delivery: InputCandidate = {
  teamId: 'T1',
  channelId: 'C_LEARNN_TAG',
  eventId: 'Ev1',
  threadTs: '1700000000.0001',
  text: 'hey <@U_BOT> help',
}

/**
 * Contract: a duplicate delivery of the same (team, channel, event) collapses to
 * exactly one registered input, even across separate store instances (a service
 * restart between the first delivery and the retry), against the real schema.
 */
describe('input dedup contract', () => {
  it('registers one input for a first delivery and its retry', () => {
    const db = openTestDb()
    const first = new SqliteInputStore(db)
    expect(first.register(delivery).isNew).toBe(true)

    const afterRestart = new SqliteInputStore(db)
    expect(afterRestart.register(delivery).isNew).toBe(false)
    expect(afterRestart.count()).toBe(1)
    db.close()
  })

  it('keeps distinct events as distinct inputs', () => {
    const db = openTestDb()
    const store = new SqliteInputStore(db)
    store.register(delivery)
    store.register({ ...delivery, eventId: 'Ev2' })
    expect(store.count()).toBe(2)
    db.close()
  })
})
