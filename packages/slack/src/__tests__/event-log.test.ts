import { describe, it, expect } from 'vitest'
import { makeMentionEvent } from '../test-utils/index.js'
import { openTestDb, SqliteRawEventStore } from '@learnn/storage-sqlite'

describe('SqliteRawEventStore', () => {
  it('records a new event and reports it as new', async () => {
    const db = openTestDb()
    const store = new SqliteRawEventStore(db)
    const event = makeMentionEvent()
    expect((await store.persist(event, event, false)).isNew).toBe(true)
    const count = db.prepare('SELECT COUNT(*) AS n FROM raw_events').get() as { n: number }
    expect(count.n).toBe(1)
    db.close()
  })

  it('collapses a duplicate delivery via the idempotency key', async () => {
    const db = openTestDb()
    const store = new SqliteRawEventStore(db)
    const event = makeMentionEvent()
    expect((await store.persist(event, event, false)).isNew).toBe(true)
    expect((await store.persist(event, event, false)).isNew).toBe(false)
    const count = db.prepare('SELECT COUNT(*) AS n FROM raw_events').get() as { n: number }
    expect(count.n).toBe(1)
    db.close()
  })
})
