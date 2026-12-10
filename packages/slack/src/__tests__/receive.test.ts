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

  it('does not forward a // note, even with the bot mention (AC-1, AC-2)', async () => {
    const store = new FakeRawEventStore()
    const { processed, process } = collect()
    await receiveEvent(
      { rawEvents: store, botUserId: 'U_BOT', process },
      makeMentionEvent({ text: '<@U_BOT> // between us' }),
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

  it('persists but forwards nothing for an other-bot mention - persist before ack (AC-3, AC-5)', async () => {
    const order: string[] = []
    const store = new FakeRawEventStore(order)
    const { processed, process } = collect()
    await receiveEvent(
      { rawEvents: store, botUserId: 'U_BOT', process },
      makeMentionEvent({ botId: 'B_OTHER' }),
      makeRecordingAck(order),
    )
    expect(order).toEqual(['persist', 'ack'])
    expect(processed).toEqual([])
  })

  it("persists but forwards nothing for the bot's own mention - persist before ack (AC-4, AC-5)", async () => {
    const order: string[] = []
    const store = new FakeRawEventStore(order)
    const { processed, process } = collect()
    await receiveEvent(
      { rawEvents: store, botUserId: 'U_BOT', process },
      makeMentionEvent({ userId: 'U_BOT' }),
      makeRecordingAck(order),
    )
    expect(order).toEqual(['persist', 'ack'])
    expect(processed).toEqual([])
  })

  it('ignores a bot message that also mentions the bot - bot-author rule wins (AC-3 edge)', async () => {
    const store = new FakeRawEventStore()
    const { processed, process } = collect()
    await receiveEvent(
      { rawEvents: store, botUserId: 'U_BOT', process },
      makeMentionEvent({ botId: 'B_OTHER', text: 'hey <@U_BOT> look here' }),
      async () => {},
    )
    expect(processed).toEqual([])
  })
})
