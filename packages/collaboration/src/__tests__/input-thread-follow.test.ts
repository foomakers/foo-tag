import { describe, expect, it } from 'vitest'
import { openTestDb, SqliteInputStore } from '@learnn/storage-sqlite'

const key = { teamId: 'T1', channelId: 'C1', threadTs: '1700000000.000100', authorId: 'U1' }

describe('followed threads', () => {
  it('follows a thread only for authors who already addressed the bot in it', async () => {
    const store = new SqliteInputStore(openTestDb())
    expect(await store.hasAddressed(key)).toBe(false)
    await store.register({ ...key, eventId: 'E1', text: 'hi', eventTs: '1700000001.000000' })

    expect(await store.hasAddressed(key)).toBe(true)
    expect(await store.hasAddressed({ ...key, authorId: 'U2' })).toBe(false)
    expect(await store.hasAddressed({ ...key, threadTs: '1700000009.000000' })).toBe(false)
    expect(await store.hasAddressed({ ...key, channelId: 'C2' })).toBe(false)
  })
})
