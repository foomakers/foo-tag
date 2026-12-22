import { describe, expect, it } from 'vitest'
import { SqliteInputStore } from '../input.js'
import { readQueueDepth } from './queue.js'
import { openTestDb } from '@learnn/storage-sqlite'

describe('readQueueDepth', () => {
  it('unavailable before the processed column exists', () => {
    expect(readQueueDepth(openTestDb())).toEqual({ available: false })
  })
  it('counts unprocessed inputs', () => {
    const db = openTestDb()
    const store = new SqliteInputStore(db)
    const c = { teamId: 'T', channelId: 'C', threadTs: '1', text: 'x' }
    store.register({ ...c, eventId: 'a' })
    store.register({ ...c, eventId: 'b' })
    store.markProcessed({ teamId: 'T', channelId: 'C', eventId: 'a' })
    expect(readQueueDepth(db)).toEqual({ available: true, value: 1 })
  })
})
