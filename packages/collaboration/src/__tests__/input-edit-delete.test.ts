import { type InputCandidate } from '@learnn/shared'
import { describe, it, expect } from 'vitest'
import { openTestDb, SqliteInputStore } from '@learnn/storage-sqlite'

const base: InputCandidate = {
  teamId: 'T1',
  channelId: 'C1',
  eventId: 'E1',
  authorId: 'U1',
  threadTs: '1700000000.000100',
  text: 'original',
  eventTs: '1700000001.000000',
}
const msg = { teamId: 'T1', channelId: 'C1', messageTs: '1700000001.000000', userId: 'U1' }
const setup = async () => {
  const db = openTestDb()
  const store = new SqliteInputStore(db)
  await store.register(base)
  return { db, store }
}
const text = async (s: SqliteInputStore) =>
  (await s.readConversation({ ...base, limit: 10 })).map(i => i.text)

describe('edit (AC-1, AC-2)', () => {
  it('replaces a pending input and keeps the prior text', async () => {
    const { db, store } = await setup()
    expect(await store.edit(msg, 'edited')).toBe('replaced')
    expect(await text(store)).toEqual(['edited'])
    const row = db.prepare('SELECT prior_text FROM inputs').get() as { prior_text: string }
    expect(row.prior_text).toBe('original')
  })

  it('last writer wins on repeated edits; empty edit replaces with empty', async () => {
    const { store } = await setup()
    await store.edit(msg, 'second')
    expect(await store.edit(msg, '')).toBe('replaced')
    expect(await text(store)).toEqual([''])
  })

  it('keeps a leased input editable until delivery and audits the replaced text', async () => {
    const { db, store } = await setup()
    expect(await store.lease(base)).toBe(true)
    expect(await store.edit(msg, 'updated')).toBe('replaced')
    expect(db.prepare('SELECT text, prior_text, consumed_at FROM inputs').get()).toEqual({
      text: 'updated',
      prior_text: 'original',
      consumed_at: null,
    })
    expect(await store.consume(base)).toBe(true)
  })

  it.each(['consumed', 'completed'])('ignores an edit once %s', async state => {
    const { db, store } = await setup()
    db.prepare('UPDATE inputs SET state = ?').run(state)
    expect(await store.edit(msg, 'late')).toBe('acted-on')
    expect(await text(store)).toEqual(['original'])
  })

  it('is a no-op for an unknown message, a legacy row without ts, or a removed input', async () => {
    const { store } = await setup()
    expect(await store.edit({ ...msg, messageTs: '9.9' }, 'x')).toBe('unknown')
    expect(await store.edit({ ...msg, messageTs: '' }, 'x')).toBe('unknown')
    await store.remove(msg)
    expect(await store.edit(msg, 'x')).toBe('unknown')
  })
})

describe('remove (AC-3, AC-4)', () => {
  it('removes a pending input so no run sees it', async () => {
    const { store } = await setup()
    expect(await store.remove(msg)).toBe('removed')
    expect(await store.leaseConversation(base)).toEqual([])
    expect(await store.remove(msg)).toBe('unknown')
  })

  it.each(['deleted while leased', 'revoked by a previous release'])(
    'never delivers or recovers an input %s',
    async scenario => {
      const { db, store } = await setup()
      expect(await store.lease(base)).toBe(true)
      if (scenario === 'deleted while leased') {
        expect.soft(await store.remove(msg)).toBe('removed')
        expect(await store.remove(msg)).toBe('unknown')
        expect(await store.edit(msg, 'late')).toBe('unknown')
      } else {
        db.exec("UPDATE inputs SET revoked_at = datetime('now')")
      }
      expect(await store.consume(base)).toBe(false)
      const restarted = new SqliteInputStore(db)
      expect.soft(await restarted.recoverLeased()).toBe(0)
      expect.soft(await restarted.pendingCount(base.channelId, base.threadTs)).toBe(0)
      expect(await restarted.leaseConversation(base)).toEqual([])
    },
  )

  it('ignores a delete by another user after delivery', async () => {
    const { store } = await setup()
    await store.lease(base)
    await store.consume(base)
    expect(await store.remove({ ...msg, userId: 'U2' })).toBe('unknown')
    expect(await store.edit(msg, 'late')).toBe('acted-on')
  })

  it('revokes a consumed input: kept and marked, never silently dropped', async () => {
    const { db, store } = await setup()
    await store.lease(base)
    await store.consume(base)
    const read = () => db.prepare<[], Record<string, unknown>>('SELECT * FROM inputs').get()
    const consumed = read()
    expect(await store.remove(msg)).toBe('revoked')
    expect(await text(store)).toEqual(['original'])
    const revoked = read()
    expect(revoked).toEqual({ ...consumed, revoked_at: expect.any(String) })
    expect(await store.remove(msg)).toBe('unknown')
    expect(await store.edit(msg, 'x')).toBe('unknown')
    expect(read()).toEqual(revoked)
  })
})

describe('migration', () => {
  it('is idempotent on re-open', async () => {
    const { db } = await setup()
    expect(() => new SqliteInputStore(db)).not.toThrow()
  })
})
