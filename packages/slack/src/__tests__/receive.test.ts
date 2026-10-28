import { describe, it, expect } from 'vitest'
import { receiveEvent } from '../receive.js'
import { FakeRawEventStore, makeRecordingAck, makeMentionEvent } from '../test-utils/index.js'

function collect(): { processed: string[]; process: (e: { eventId: string }) => Promise<void> } {
  const processed: string[] = []
  return { processed, process: async e => void processed.push(e.eventId) }
}

describe('receiveEvent', () => {
  it('persists the event before acking', async () => {
    const order: string[] = []
    const store = new FakeRawEventStore(order)
    const { process } = collect()
    await receiveEvent(
      { rawEvents: store, botUserId: 'U_BOT', process },
      makeMentionEvent(),
      makeRecordingAck(order),
    )
    expect(order).toEqual(['persist', 'ack'])
  })

  it('forwards a first-delivery actionable mention downstream', async () => {
    const store = new FakeRawEventStore()
    const { processed, process } = collect()
    await receiveEvent(
      { rawEvents: store, botUserId: 'U_BOT', process },
      makeMentionEvent(),
      async () => {},
    )
    expect(processed).toEqual(['Ev1'])
  })

  it('does nothing for a non-mention message (AC-2)', async () => {
    const store = new FakeRawEventStore()
    const { processed, process } = collect()
    await receiveEvent(
      { rawEvents: store, botUserId: 'U_BOT', process },
      makeMentionEvent({ text: 'just chatting' }),
      async () => {},
    )
    expect(processed).toEqual([])
  })

  it('collapses a re-delivered event to a single downstream call (AC-3)', async () => {
    const store = new FakeRawEventStore()
    const { processed, process } = collect()
    const event = makeMentionEvent()
    await receiveEvent({ rawEvents: store, botUserId: 'U_BOT', process }, event, async () => {})
    await receiveEvent({ rawEvents: store, botUserId: 'U_BOT', process }, event, async () => {})
    expect(processed).toEqual(['Ev1'])
  })

  it('ignores the bot/self and other bots', async () => {
    const store = new FakeRawEventStore()
    const { processed, process } = collect()
    await receiveEvent(
      { rawEvents: store, botUserId: 'U_BOT', process },
      makeMentionEvent({ botId: 'B1' }),
      async () => {},
    )
    expect(processed).toEqual([])
  })
})
