import { describe, expect, it } from 'vitest'
import { collaborationReads, openTestDb, SqliteInputStore, type Db } from '@learnn/storage-sqlite'

const readQueueDepth = (db: Db) => collaborationReads(db).queueDepth()

describe('readQueueDepth', () => {
  it('unavailable before the processed column exists', async () => {
    expect(await readQueueDepth(openTestDb())).toEqual({ available: false })
  })
  it('counts unprocessed inputs', async () => {
    const db = openTestDb()
    const store = new SqliteInputStore(db)
    const c = { teamId: 'T', channelId: 'C', threadTs: '1', text: 'x' }
    await store.register({ ...c, eventId: 'a' })
    await store.register({ ...c, eventId: 'b' })
    await store.markProcessed({ teamId: 'T', channelId: 'C', eventId: 'a' })
    expect(await readQueueDepth(db)).toEqual({ available: true, value: 1 })
  })
})
