import { describe, it, expect } from 'vitest'
import Database from 'better-sqlite3'
import { openTestDb } from '@learnn/shared/test-utils'
import { SqliteInputStore } from '../input.js'

const LEGACY = `CREATE TABLE inputs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  team_id TEXT NOT NULL,
  channel_id TEXT NOT NULL,
  event_id TEXT NOT NULL,
  thread_ts TEXT NOT NULL,
  text TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE (team_id, channel_id, event_id)
)`

function legacyDb(): Database.Database {
  const db = new Database(':memory:')
  db.exec(LEGACY)
  const ins = db.prepare(
    'INSERT INTO inputs (team_id, channel_id, event_id, thread_ts, text) VALUES (?, ?, ?, ?, ?)',
  )
  ins.run('T1', 'C', 'E1', '1.1', 'a')
  ins.run('T1', 'C', 'E2', '1.1', 'b')
  return db
}

describe('SqliteInputStore legacy rows (AC-1 pending (unprocessed))', () => {
  it('r3-g2-w1: pre-existing rows are not pending after migration', () => {
    const db = legacyDb()
    const store = new SqliteInputStore(db)
    expect(store.pendingCount('C', '1.1')).toBe(0)
    db.close()
  })

  it('r3-g2-i1: a newly registered row after migration still counts 1', () => {
    const db = legacyDb()
    const store = new SqliteInputStore(db)
    store.register({ teamId: 'T1', channelId: 'C', eventId: 'E3', threadTs: '1.1', text: 'c' })
    expect(store.pendingCount('C', '1.1')).toBe(1)
    db.close()
  })

  it('r3-g2-b1: reopening a migrated DB keeps a new row pending', () => {
    const db = legacyDb()
    new SqliteInputStore(db).register({
      teamId: 'T1',
      channelId: 'C',
      eventId: 'E3',
      threadTs: '1.1',
      text: 'c',
    })
    const reopened = new SqliteInputStore(db)
    expect(reopened.pendingCount('C', '1.1')).toBe(1)
    db.close()
  })

  it('r3-g2-c1: fresh DB (no legacy rows) counts a new row as pending', () => {
    const db = openTestDb()
    const store = new SqliteInputStore(db)
    store.register({ teamId: 'T1', channelId: 'C', eventId: 'E1', threadTs: '1.1', text: 'a' })
    expect(store.pendingCount('C', '1.1')).toBe(1)
    db.close()
  })

  it('r3-g2-i2: migrated legacy rows are not pending yet stay readable as conversation', () => {
    const db = legacyDb()
    const store = new SqliteInputStore(db)
    expect(store.pendingCount('C', '1.1')).toBe(0)
    const q = { teamId: 'T1', channelId: 'C', threadTs: '1.1', limit: 10 }
    expect(store.readConversation(q).map(i => i.text)).toEqual(['a', 'b'])
    db.close()
  })
})
