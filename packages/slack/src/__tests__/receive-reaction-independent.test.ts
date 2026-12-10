import { describe, it, expect } from 'vitest'
import type { SlackMessageEvent } from '../events.js'
import { receiveEvent } from '../receive.js'
import { FakeRawEventStore, makeMentionEvent } from '../test-utils/index.js'

const settle = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms))

function setup(react: (e: SlackMessageEvent) => Promise<void>) {
  const processed: string[] = []
  const errors: unknown[] = []
  const run = receiveEvent(
    {
      rawEvents: new FakeRawEventStore(),
      botUserId: 'U_BOT',
      process: async e => void processed.push(e.eventId),
      react,
      onReactError: e => void errors.push(e),
    },
    makeMentionEvent(),
    async () => {},
  )
  return { processed, errors, run }
}

describe('receiveEvent reaction is independent of the run (r0-2)', () => {
  it('W-r0-2a: process is called while a reaction never resolves', async () => {
    const { processed } = setup(() => new Promise<void>(() => {}))
    await settle(50)
    expect(processed).toHaveLength(1)
  })

  it('W-r0-2b: process runs before a slow reaction later fails, and the failure is still reported', async () => {
    let rejectReaction: (e: Error) => void = () => {}
    const { processed, errors } = setup(
      () => new Promise<void>((_, reject) => void (rejectReaction = reject)),
    )
    await settle(50)
    expect(processed).toHaveLength(1)
    rejectReaction(new Error('429'))
    await settle(20)
    expect(errors).toHaveLength(1)
  })

  it('C-r0-2c: a rejected reaction is reported and process still runs', async () => {
    const { processed, errors, run } = setup(() => Promise.reject(new Error('boom')))
    await run
    await settle(20)
    expect(processed).toHaveLength(1)
    expect(errors).toHaveLength(1)
  })

  it('C-r0-2d: a synchronously throwing reaction is reported and process still runs', async () => {
    const { processed, errors, run } = setup(() => {
      throw new Error('sync boom')
    })
    await run
    await settle(20)
    expect(processed).toHaveLength(1)
    expect(errors).toHaveLength(1)
  })

  it('C-r0-2e: a fast successful reaction does not report an error', async () => {
    const { processed, errors, run } = setup(async () => {})
    await run
    await settle(20)
    expect(processed).toHaveLength(1)
    expect(errors).toEqual([])
  })
})
