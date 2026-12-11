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

describe('receiveEvent acknowledgement reaction (AC-1, AC-4)', () => {
  const deps = (store: FakeRawEventStore, react: () => Promise<void>, errors: unknown[] = []) => ({
    rawEvents: store,
    botUserId: 'U_BOT',
    process: async () => {},
    react,
    onReactError: (e: unknown) => void errors.push(e),
  })

  it('reacts once to a registered actionable mention', async () => {
    const calls: string[] = []
    const react = async () => void calls.push('react')
    await receiveEvent(deps(new FakeRawEventStore(), react), makeMentionEvent(), async () => {})
    expect(calls).toEqual(['react'])
  })

  it('reacts before the run is processed - reaction is the first feedback (AC-1)', async () => {
    const calls: string[] = []
    await receiveEvent(
      {
        ...deps(new FakeRawEventStore(), async () => void calls.push('react')),
        process: async () => void calls.push('process'),
      },
      makeMentionEvent(),
      async () => {},
    )
    expect(calls).toEqual(['react', 'process'])
  })

  it('does not react again on a re-delivered event', async () => {
    const calls: string[] = []
    const store = new FakeRawEventStore()
    const react = async () => void calls.push('react')
    await receiveEvent(deps(store, react), makeMentionEvent(), async () => {})
    await receiveEvent(deps(store, react), makeMentionEvent(), async () => {})
    expect(calls).toEqual(['react'])
  })

  it('does not react to a non-mention message', async () => {
    const calls: string[] = []
    const react = async () => void calls.push('react')
    await receiveEvent(
      deps(new FakeRawEventStore(), react),
      makeMentionEvent({ text: 'chat' }),
      async () => {},
    )
    expect(calls).toEqual([])
  })

  it('a failed reaction is reported and the run still proceeds (edge)', async () => {
    const errors: unknown[] = []
    const processed: string[] = []
    const react = async () => {
      throw new Error('boom')
    }
    await receiveEvent(
      {
        ...deps(new FakeRawEventStore(), react, errors),
        process: async e => void processed.push(e.eventId),
      },
      makeMentionEvent(),
      async () => {},
    )
    expect(errors).toHaveLength(1)
    expect(processed).toEqual(['Ev1'])
  })
})
