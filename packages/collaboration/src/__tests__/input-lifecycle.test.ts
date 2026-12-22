import { type InputCandidate } from '@learnn/shared'
import { describe, it, expect } from 'vitest'
import { openTestDb, SqliteInputStore } from '@learnn/storage-sqlite'

const base: InputCandidate = {
  teamId: 'T1',
  channelId: 'C1',
  eventId: 'E1',
  threadTs: '1700000000.000100',
  text: 'x',
}
const conv = { teamId: 'T1', channelId: 'C1', threadTs: base.threadTs }
const setup = () => {
  const db = openTestDb()
  return { db, store: new SqliteInputStore(db) }
}

describe('ordered, author-tagged conversation reads (AC-1)', () => {
  it('orders by event ts across authors, whatever the registration order', async () => {
    const { db, store } = setup()
    await store.register({
      ...base,
      eventId: 'E3',
      eventTs: '1700000003.000000',
      authorId: 'U3',
      text: 'c',
    })
    await store.register({
      ...base,
      eventId: 'E1',
      eventTs: '1700000001.000000',
      authorId: 'U1',
      text: 'a',
    })
    await store.register({
      ...base,
      eventId: 'E2',
      eventTs: '1700000002.000000',
      authorId: 'U2',
      text: 'b',
    })
    const got = await store.readConversation({ ...conv, limit: 10 })
    expect(got.map(i => [i.text, i.authorId])).toEqual([
      ['a', 'U1'],
      ['b', 'U2'],
      ['c', 'U3'],
    ])
    db.close()
  })

  it('breaks an equal event ts by event_id', async () => {
    const { db, store } = setup()
    for (const id of ['Eb', 'Ea', 'Ec'])
      await store.register({ ...base, eventId: id, eventTs: '1700000001.000000', text: id })
    expect((await store.readConversation({ ...conv, limit: 10 })).map(i => i.text)).toEqual([
      'Ea',
      'Eb',
      'Ec',
    ])
    db.close()
  })

  it('keeps the most recent `limit` in send order', async () => {
    const { db, store } = setup()
    await store.register({ ...base, eventId: 'E9', eventTs: '1700000009.000000', text: 'late-ts' })
    await store.register({ ...base, eventId: 'E1', eventTs: '1700000001.000000', text: 'early-ts' })
    await store.register({ ...base, eventId: 'E5', eventTs: '1700000005.000000', text: 'mid' })
    expect((await store.readConversation({ ...conv, limit: 2 })).map(i => i.text)).toEqual([
      'mid',
      'late-ts',
    ])
    db.close()
  })

  it('a retry with the same event id stays one input', async () => {
    const { db, store } = setup()
    expect((await store.register({ ...base, authorId: 'U1' })).isNew).toBe(true)
    expect((await store.register({ ...base, authorId: 'U1' })).isNew).toBe(false)
    expect(await store.readConversation({ ...conv, limit: 10 })).toHaveLength(1)
    db.close()
  })
})

describe('input lifecycle pending → leased → consumed → completed (AC-3)', () => {
  it('walks the happy path in order and rejects skipped or repeated steps', async () => {
    const { db, store } = setup()
    await store.register(base)
    expect(await store.consume(base)).toBe(false) // not leased yet
    expect(await store.lease(base)).toBe(true)
    expect(await store.lease(base)).toBe(false) // already leased
    expect(await store.complete(base)).toBe(false) // not consumed yet
    expect(await store.consume(base)).toBe(true)
    expect(await store.complete(base)).toBe(true)
    expect(await store.complete(base)).toBe(false)
    expect(await store.lease(base)).toBe(false)
    expect(await store.pendingCount('C1', base.threadTs)).toBe(0)
    db.close()
  })

  it('two concurrent leasers over the same pending set get disjoint inputs', async () => {
    const { db, store } = setup()
    for (const n of [1, 2, 3]) await store.register({ ...base, eventId: `E${n}`, eventTs: `${n}` })
    const second = new SqliteInputStore(db)
    const a = await store.leaseConversation(conv)
    const b = await second.leaseConversation(conv)
    expect(a.map(i => i.eventId)).toEqual(['E1', 'E2', 'E3'])
    expect(b).toEqual([])
    db.close()
  })

  it('leaseConversation leases only that conversation, in send order', async () => {
    const { db, store } = setup()
    await store.register({ ...base, eventId: 'E2', eventTs: '2', authorId: 'U2' })
    await store.register({ ...base, eventId: 'E1', eventTs: '1', authorId: 'U1' })
    await store.register({ ...base, eventId: 'E3', threadTs: 'other', eventTs: '3' })
    expect((await store.leaseConversation(conv)).map(i => [i.eventId, i.authorId])).toEqual([
      ['E1', 'U1'],
      ['E2', 'U2'],
    ])
    expect(await store.lease({ ...base, eventId: 'E3' })).toBe(true)
    db.close()
  })
})

describe('late events (AC-4)', () => {
  it('an input arriving after a completed one is a new pending input, processed once', async () => {
    const { db, store } = setup()
    await store.register({ ...base, eventId: 'E1', eventTs: '1' })
    for (const i of await store.leaseConversation(conv)) {
      await store.consume(i)
      await store.complete(i)
    }
    await store.register({ ...base, eventId: 'E2', eventTs: '2' })
    expect((await store.leaseConversation(conv)).map(i => i.eventId)).toEqual(['E2'])
    expect(await store.leaseConversation(conv)).toEqual([])
    db.close()
  })

  it('a late event with an older ts is ordered before newer ones already read', async () => {
    const { db, store } = setup()
    await store.register({ ...base, eventId: 'E2', eventTs: '2' })
    await store.register({ ...base, eventId: 'E1', eventTs: '1' })
    expect((await store.readConversation({ ...conv, limit: 10 })).map(i => i.eventId)).toEqual([
      'E1',
      'E2',
    ])
    db.close()
  })
})

describe('crash recovery (AC-3)', () => {
  it('a leased, unconsumed input is re-leased once after recovery', async () => {
    const { db, store } = setup()
    await store.register(base)
    expect(await store.lease(base)).toBe(true) // crash here
    const restarted = new SqliteInputStore(db)
    expect(await restarted.leaseConversation(conv)).toEqual([])
    expect(await restarted.recoverLeased()).toBe(1)
    expect((await restarted.leaseConversation(conv)).map(i => i.eventId)).toEqual(['E1'])
    expect(await restarted.recoverLeased()).toBe(1) // still leased until consumed
    db.close()
  })

  it('never re-leases a consumed or completed input', async () => {
    const { db, store } = setup()
    await store.register({ ...base, eventId: 'E1' })
    await store.register({ ...base, eventId: 'E2' })
    await store.lease({ ...base, eventId: 'E1' })
    await store.consume({ ...base, eventId: 'E1' })
    await store.lease({ ...base, eventId: 'E2' })
    await store.consume({ ...base, eventId: 'E2' })
    await store.complete({ ...base, eventId: 'E2' })
    expect(await store.recoverLeased()).toBe(0)
    expect(await store.leaseConversation(conv)).toEqual([])
    db.close()
  })

  it('markProcessed completes the input and legacy pendingCount semantics hold', async () => {
    const { db, store } = setup()
    await store.register(base)
    await store.markProcessed(base)
    expect(await store.lease(base)).toBe(false)
    expect(await store.pendingCount('C1', base.threadTs)).toBe(0)
    db.close()
  })
})
