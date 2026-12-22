import { SqliteInputStore } from '@learnn/storage-sqlite'
import { describe, it, expect } from 'vitest'
import Database from 'better-sqlite3'

const conv = { teamId: 'T1', channelId: 'C', threadTs: '1.1' }
const key = (eventId: string) => ({ teamId: 'T1', channelId: 'C', eventId })

// Intermediate schema: `processed` exists, `state` does not.
function processedDb(): Database.Database {
  const db = new Database(':memory:')
  db.exec(`CREATE TABLE inputs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    team_id TEXT NOT NULL,
    channel_id TEXT NOT NULL,
    event_id TEXT NOT NULL,
    thread_ts TEXT NOT NULL,
    text TEXT NOT NULL,
    processed INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    UNIQUE (team_id, channel_id, event_id)
  )`)
  const ins = db.prepare(
    'INSERT INTO inputs (team_id, channel_id, event_id, thread_ts, text, processed) VALUES (?, ?, ?, ?, ?, ?)',
  )
  ins.run('T1', 'C', 'E1', '1.1', 'done', 1)
  ins.run('T1', 'C', 'E2', '1.1', 'open', 0)
  return db
}

describe('SqliteInputStore legacy state backfill (T-1 / AC-3 exactly-once)', () => {
  it('r1-g2-w1: processed=1 rows are not leasable after the state column is added', async () => {
    const db = processedDb()
    const store = new SqliteInputStore(db)
    expect(await store.lease(key('E1'))).toBe(false)
    expect((await store.leaseConversation(conv)).map(i => i.eventId)).toEqual(['E2'])
    db.close()
  })

  it('r1-g2-w2: a legacy table with only processed=1 rows leases nothing', async () => {
    const db = processedDb()
    db.exec("DELETE FROM inputs WHERE event_id = 'E2'")
    const store = new SqliteInputStore(db)
    expect(await store.leaseConversation(conv)).toEqual([])
    expect(await store.lease(key('E1'))).toBe(false)
    db.close()
  })

  it('r1-g2-c1: a processed=0 legacy row stays pending and leasable once', async () => {
    const db = processedDb()
    const store = new SqliteInputStore(db)
    expect(await store.lease(key('E2'))).toBe(true)
    expect(await store.lease(key('E2'))).toBe(false)
    db.close()
  })
})
