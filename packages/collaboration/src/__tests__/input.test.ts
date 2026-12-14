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

  it('stores the Slack message timestamp separately from event order', () => {
    const db = openTestDb()
    const store = new SqliteInputStore(db)
    const input = { ...candidate, messageTs: '1700000001.000100', eventTs: '1700000001.000200' }
    store.register(input)
    expect(db.prepare('SELECT message_ts, event_ts FROM inputs').get()).toEqual({
      message_ts: input.messageTs,
      event_ts: input.eventTs,
    })
    db.close()
  })

  it('finds a registered message only within its team, channel and thread', () => {
    const db = openTestDb()
    const store = new SqliteInputStore(db)
    const { teamId, channelId, threadTs } = candidate
    const key = { teamId, channelId, threadTs, messageTs: '1700000001.000100' }
    const input = { ...candidate, ...key, eventTs: '1700000001.000200' }
    store.register(input)
    expect(store.findByMessageTs(key)).toMatchObject(input)
    expect(store.findByMessageTs({ ...key, threadTs: '9.9' })).toBeUndefined()
    expect(store.findByMessageTs({ ...key, channelId: 'C2' })).toBeUndefined()
    expect(store.findByMessageTs({ ...key, teamId: 'T2' })).toBeUndefined()
    expect(store.findByMessageTs({ ...key, messageTs: input.eventTs })).toBeUndefined()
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

  describe('readConversation', () => {
    const q = { teamId: 'T1', channelId: 'C1', threadTs: '1700000000.0001', limit: 10 }

    it("returns a thread's inputs oldest→newest", () => {
      const db = openTestDb()
      const store = new SqliteInputStore(db)
      store.register({ ...candidate, eventId: 'E1', text: 'one' })
      store.register({ ...candidate, eventId: 'E2', text: 'two' })
      expect(store.readConversation(q).map(i => i.text)).toEqual(['one', 'two'])
      db.close()
    })

    it('is empty for a fresh thread', () => {
      const db = openTestDb()
      expect(new SqliteInputStore(db).readConversation(q)).toEqual([])
      db.close()
    })

    it('keeps only the most recent `limit` inputs, chronological', () => {
      const db = openTestDb()
      const store = new SqliteInputStore(db)
      for (const n of [1, 2, 3, 4])
        store.register({ ...candidate, eventId: `E${n}`, text: `m${n}` })
      expect(store.readConversation({ ...q, limit: 2 }).map(i => i.text)).toEqual(['m3', 'm4'])
      expect(store.readConversation({ ...q, limit: 0 })).toEqual([])
      db.close()
    })

    it('never leaks another thread, channel or team (AC-3)', () => {
      const db = openTestDb()
      const store = new SqliteInputStore(db)
      store.register({ ...candidate, eventId: 'E1', text: 'mine' })
      store.register({ ...candidate, eventId: 'E2', threadTs: '999.1', text: 'other thread' })
      store.register({ ...candidate, eventId: 'E3', channelId: 'C2', text: 'other channel' })
      store.register({ ...candidate, eventId: 'E4', teamId: 'T2', text: 'other team' })
      expect(store.readConversation(q).map(i => i.text)).toEqual(['mine'])
      db.close()
    })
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

describe('SqliteInputStore.markProcessed', () => {
  it('drops pendingCount for the marked input only, idempotently', () => {
    const db = openTestDb()
    const store = new SqliteInputStore(db)
    store.register(candidate)
    store.register({ ...candidate, eventId: 'E2' })
    store.register({ ...candidate, eventId: 'E3', threadTs: 'other' })
    store.markProcessed(candidate)
    expect(store.pendingCount('C1', candidate.threadTs)).toBe(1)
    store.markProcessed(candidate)
    expect(store.pendingCount('C1', candidate.threadTs)).toBe(1)
    expect(store.pendingCount('C1', 'other')).toBe(1)
    store.markProcessed({ ...candidate, eventId: 'E2' })
    expect(store.pendingCount('C1', candidate.threadTs)).toBe(0)
    db.close()
  })

  it('does not touch another team or channel with the same event id', () => {
    const db = openTestDb()
    const store = new SqliteInputStore(db)
    store.register(candidate)
    store.markProcessed({ ...candidate, teamId: 'T2' })
    store.markProcessed({ ...candidate, channelId: 'C2' })
    expect(store.pendingCount('C1', candidate.threadTs)).toBe(1)
    db.close()
  })
})
