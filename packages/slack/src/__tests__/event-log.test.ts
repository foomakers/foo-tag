import { describe, it, expect } from 'vitest'
import { openTestDb } from '@learnn/shared/test-utils'
import { SqliteRawEventStore } from '../event-log.js'
import { makeMentionEvent } from '../test-utils/index.js'

describe('SqliteRawEventStore', () => {
  it('records a new event and reports it as new', () => {
    const db = openTestDb()
    const store = new SqliteRawEventStore(db)
    expect(store.persist(makeMentionEvent()).isNew).toBe(true)
    const count = db.prepare('SELECT COUNT(*) AS n FROM raw_events').get() as { n: number }
    expect(count.n).toBe(1)
    db.close()
  })

  it('collapses a duplicate delivery via the idempotency key', () => {
    const db = openTestDb()
    const store = new SqliteRawEventStore(db)
    const event = makeMentionEvent()
    expect(store.persist(event).isNew).toBe(true)
    expect(store.persist(event).isNew).toBe(false)
    const count = db.prepare('SELECT COUNT(*) AS n FROM raw_events').get() as { n: number }
    expect(count.n).toBe(1)
    db.close()
  })
})
