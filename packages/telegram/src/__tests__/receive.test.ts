import { describe, expect, it } from 'vitest'
import { UnsentRefusal, type ChannelChange, type ChannelMessage } from '@learnn/shared'
import { openDb } from '@learnn/storage-sqlite'
import { createUpdateHandler } from '../receive.js'
import { ThreadStore } from '../threads.js'
import type { TgUpdate } from '../types.js'

const mention: TgUpdate = {
  update_id: 1,
  message: {
    message_id: 10,
    chat: { id: -100 },
    from: { id: 7 },
    text: '@bot run x',
    entities: [{ type: 'mention', offset: 0, length: 4 }],
  },
}

function setup(process?: (m: ChannelMessage) => Promise<void>) {
  const messages: ChannelMessage[] = []
  const changes: ChannelChange[] = []
  const acked: string[] = []
  const handle = createUpdateHandler({
    bot: { botUserId: '99', botName: 'bot' },
    threads: new ThreadStore(openDb(':memory:')),
    process: async (m, ack) => {
      messages.push(m)
      await ack()
      await process?.(m)
    },
    processChange: async c => void changes.push(c),
    acknowledge: async m => void acked.push(m.ts),
  })
  return { handle, messages, changes, acked }
}

describe('update handler', () => {
  it('maps a mention to the core and acknowledges through the ack callback', async () => {
    const t = setup()
    await t.handle(mention)
    expect(t.messages).toHaveLength(1)
    expect(t.messages[0]?.text).toBe('run x')
    expect(t.acked).toEqual(['10'])
  })

  it('routes edited_message to processChange', async () => {
    const t = setup()
    await t.handle({
      update_id: 2,
      edited_message: { ...mention.message!, edit_date: 5, text: 'edited' },
    })
    expect(t.changes).toMatchObject([{ kind: 'edited', text: 'edited', messageTs: '10' }])
  })

  it('does not call the core for ignored updates', async () => {
    const t = setup()
    await t.handle({ update_id: 3, message: { ...mention.message!, entities: [] } })
    expect(t.messages).toEqual([])
  })

  it('retries a confirmed-unsent refusal once, after retryAt, as a refusal retry', async () => {
    let calls = 0
    const t = setup(async () => {
      if (calls++ === 0) throw new UnsentRefusal(new Error('429'), Date.now() + 5)
    })
    await t.handle(mention)
    expect(t.messages.map(m => m.retryRefusal)).toEqual([undefined, true])
  })

  it('gives up with the original error when the retry fails too', async () => {
    const t = setup(async () => {
      throw new UnsentRefusal(new Error('still limited'), Date.now())
    })
    await expect(t.handle(mention)).rejects.toThrow('still limited')
    expect(t.messages).toHaveLength(2)
  })
})
