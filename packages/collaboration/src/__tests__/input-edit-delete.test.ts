import { describe, it, expect } from 'vitest'
import { openTestDb } from '@learnn/shared/test-utils'
import { SqliteInputStore, type InputCandidate } from '../input.js'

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
const setup = () => {
  const db = openTestDb()
  const store = new SqliteInputStore(db)
  store.register(base)
  return { db, store }
}
const text = (s: SqliteInputStore) => s.readConversation({ ...base, limit: 10 }).map(i => i.text)

describe('edit (AC-1, AC-2)', () => {
  it('replaces a pending input and keeps the prior text', () => {
    const { db, store } = setup()
    expect(store.edit(msg, 'edited')).toBe('replaced')
    expect(text(store)).toEqual(['edited'])
    const row = db.prepare('SELECT prior_text FROM inputs').get() as { prior_text: string }
    expect(row.prior_text).toBe('original')
  })

  it('last writer wins on repeated edits; empty edit replaces with empty', () => {
    const { store } = setup()
    store.edit(msg, 'second')
    expect(store.edit(msg, '')).toBe('replaced')
    expect(text(store)).toEqual([''])
  })

  it('keeps a leased input editable until delivery and audits the replaced text', () => {
    const { db, store } = setup()
    expect(store.lease(base)).toBe(true)
    expect(store.edit(msg, 'updated')).toBe('replaced')
    expect(db.prepare('SELECT text, prior_text, consumed_at FROM inputs').get()).toEqual({
      text: 'updated',
      prior_text: 'original',
      consumed_at: null,
    })
    expect(store.consume(base)).toBe(true)
  })

  it.each(['consumed', 'completed'])('ignores an edit once %s', state => {
    const { db, store } = setup()
    db.prepare('UPDATE inputs SET state = ?').run(state)
    expect(store.edit(msg, 'late')).toBe('acted-on')
    expect(text(store)).toEqual(['original'])
  })

  it('is a no-op for an unknown message, a legacy row without ts, or a removed input', () => {
    const { store } = setup()
    expect(store.edit({ ...msg, messageTs: '9.9' }, 'x')).toBe('unknown')
    expect(store.edit({ ...msg, messageTs: '' }, 'x')).toBe('unknown')
    store.remove(msg)
    expect(store.edit(msg, 'x')).toBe('unknown')
  })
})

describe('remove (AC-3, AC-4)', () => {
  it('removes a pending input so no run sees it', () => {
    const { store } = setup()
    expect(store.remove(msg)).toBe('removed')
    expect(store.leaseConversation(base)).toEqual([])
    expect(store.remove(msg)).toBe('unknown')
  })

  it.each(['deleted while leased', 'revoked by a previous release'])(
    'never delivers or recovers an input %s',
    scenario => {
      const { db, store } = setup()
      expect(store.lease(base)).toBe(true)
      if (scenario === 'deleted while leased') {
        expect.soft(store.remove(msg)).toBe('removed')
        expect(store.remove(msg)).toBe('unknown')
        expect(store.edit(msg, 'late')).toBe('unknown')
      } else {
        db.exec("UPDATE inputs SET revoked_at = datetime('now')")
      }
      expect(store.consume(base)).toBe(false)
      const restarted = new SqliteInputStore(db)
      expect.soft(restarted.recoverLeased()).toBe(0)
      expect.soft(restarted.pendingCount(base.channelId, base.threadTs)).toBe(0)
      expect(restarted.leaseConversation(base)).toEqual([])
    },
  )

  it('ignores a delete by another user after delivery', () => {
    const { store } = setup()
    store.lease(base)
    store.consume(base)
    expect(store.remove({ ...msg, userId: 'U2' })).toBe('unknown')
    expect(store.edit(msg, 'late')).toBe('acted-on')
  })

  it('revokes a consumed input: kept and marked, never silently dropped', () => {
    const { db, store } = setup()
    store.lease(base)
    store.consume(base)
    const read = () => db.prepare<[], Record<string, unknown>>('SELECT * FROM inputs').get()
    const consumed = read()
    expect(store.remove(msg)).toBe('revoked')
    expect(text(store)).toEqual(['original'])
    const revoked = read()
    expect(revoked).toEqual({ ...consumed, revoked_at: expect.any(String) })
    expect(store.remove(msg)).toBe('unknown')
    expect(store.edit(msg, 'x')).toBe('unknown')
    expect(read()).toEqual(revoked)
  })
})

describe('migration', () => {
  it('is idempotent on re-open', () => {
    const { db } = setup()
    expect(() => new SqliteInputStore(db)).not.toThrow()
  })
})
