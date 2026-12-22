import { describe, it, expect } from 'vitest'
import { makeMentionEvent } from '../test-utils/index.js'
import type { RawEventStore } from '@learnn/shared'
import { processPendingChange } from '../event-log.js'
import type { SlackMessageChange } from '../events.js'
import { openTestDb, SqliteRawEventStore } from '@learnn/storage-sqlite'

describe('processPendingChange', () => {
  it('F-1: a duplicate whose pending check resolves late does not reprocess', async () => {
    let pending = true
    let checks = 0
    let release = () => {}
    const gate = new Promise<void>(resolve => (release = resolve))
    const store = {
      isChangePending: async () => {
        const answer = pending
        if (++checks === 2) await gate
        return answer
      },
      clearChangePending: async () => void (pending = false),
    } as unknown as RawEventStore
    let runs = 0
    const change = { teamId: 'T', channelId: 'C', eventId: 'E' } as SlackMessageChange
    const run = () => processPendingChange(store, change, async () => void runs++)
    const first = run()
    const second = run()
    await first
    release()
    await second
    expect(runs).toBe(1)
  })
})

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
