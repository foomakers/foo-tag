import { describe, it, expect } from 'vitest'
import { openTestDb } from '@learnn/shared/test-utils'
import { SqliteInputStore, type InputCandidate } from '../input.js'

const base: InputCandidate = {
  teamId: 'T1',
  channelId: 'C1',
  eventId: 'E1',
  threadTs: '1700000000.000100',
  text: 'original',
  eventTs: '1700000001.000000',
}
const msg = { teamId: 'T1', channelId: 'C1', messageTs: '1700000001.000000' }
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

  it.each(['leased', 'consumed', 'completed'])('ignores an edit once %s', state => {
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

  it('revokes a consumed input: kept and marked, never silently dropped', () => {
    const { db, store } = setup()
    store.lease(base)
    store.consume(base)
    expect(store.remove(msg)).toBe('revoked')
    expect(text(store)).toEqual(['original'])
    const row = db.prepare('SELECT revoked_at FROM inputs').get() as { revoked_at: string }
    expect(row.revoked_at).not.toBeNull()
    expect(store.remove(msg)).toBe('unknown')
    expect(store.edit(msg, 'x')).toBe('unknown')
  })
})

describe('migration', () => {
  it('is idempotent on re-open', () => {
    const { db } = setup()
    expect(() => new SqliteInputStore(db)).not.toThrow()
  })
})
