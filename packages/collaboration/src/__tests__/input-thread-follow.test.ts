import { describe, expect, it } from 'vitest'
import { openTestDb } from '@learnn/shared/test-utils'
import { SqliteInputStore } from '../input.js'

const key = { teamId: 'T1', channelId: 'C1', threadTs: '1700000000.000100', authorId: 'U1' }

describe('followed threads', () => {
  it('follows a thread only for authors who already addressed the bot in it', () => {
    const store = new SqliteInputStore(openTestDb())
    expect(store.hasAddressed(key)).toBe(false)
    store.register({ ...key, eventId: 'E1', text: 'hi', eventTs: '1700000001.000000' })

    expect(store.hasAddressed(key)).toBe(true)
    expect(store.hasAddressed({ ...key, authorId: 'U2' })).toBe(false)
    expect(store.hasAddressed({ ...key, threadTs: '1700000009.000000' })).toBe(false)
    expect(store.hasAddressed({ ...key, channelId: 'C2' })).toBe(false)
  })
})
