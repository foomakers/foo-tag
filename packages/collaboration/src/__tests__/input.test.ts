import { describe, it, expect } from 'vitest'
import { openTestDb } from '@learnn/shared/test-utils'
import { SqliteInputStore, type InputCandidate } from '../input.js'

const candidate: InputCandidate = {
  teamId: 'T1',
  channelId: 'C1',
  eventId: 'E1',
  threadTs: '1700000000.0001',
  text: 'hey <@U_BOT>',
}

describe('SqliteInputStore', () => {
  it('registers a new input', () => {
    const db = openTestDb()
    const store = new SqliteInputStore(db)
    expect(store.register(candidate).isNew).toBe(true)
    expect(store.count()).toBe(1)
    db.close()
  })

  it('collapses a duplicate delivery to one input (AC-3)', () => {
    const db = openTestDb()
    const store = new SqliteInputStore(db)
    expect(store.register(candidate).isNew).toBe(true)
    expect(store.register(candidate).isNew).toBe(false)
    expect(store.count()).toBe(1)
    db.close()
  })
})

describe('SqliteInputStore.pendingCount (status)', () => {
  it('counts registered inputs of one thread only', () => {
    const db = openTestDb()
    const store = new SqliteInputStore(db)
    expect(store.pendingCount('C1', candidate.threadTs)).toBe(0)
    store.register(candidate)
    store.register({ ...candidate, eventId: 'E2' })
    store.register({ ...candidate, eventId: 'E3', threadTs: 'other' })
    expect(store.pendingCount('C1', candidate.threadTs)).toBe(2)
    expect(store.pendingCount('C2', candidate.threadTs)).toBe(0)
    db.close()
  })
})
