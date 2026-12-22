import { describe, expect, it } from 'vitest'
import { publishRefusal } from '@learnn/shared'
import { openDb } from '@learnn/storage-sqlite'
import { TelegramApi } from '../api.js'
import { ThreadStore } from '../threads.js'
import { TelegramConversationPublisher } from '../publish/conversation.js'
import { reactionEmoji } from '../publish/reactions.js'
import { FakeTelegram } from '../test-utils/index.js'

function setup() {
  const fake = new FakeTelegram()
  const threads = new ThreadStore(openDb(':memory:'))
  const sleeps: number[] = []
  const api = new TelegramApi({ token: '1:t', fetch: fake.fetch, now: () => 0 })
  const publisher = new TelegramConversationPublisher(
    api,
    threads,
    async ms => void sleeps.push(ms),
    () => 0,
  )
  return { fake, threads, publisher, sleeps }
}

describe('reactions', () => {
  it('maps core names to Telegram-allowed emoji and drops the rest', () => {
    expect(reactionEmoji('eyes')).toBe('👀')
    expect(reactionEmoji('white_check_mark')).toBeUndefined()
  })

  it('skips an unsupported reaction silently, sends a supported one', async () => {
    const { fake, publisher } = setup()
    await publisher.addReaction('-100', '10', 'white_check_mark')
    expect(fake.calls).toEqual([])
    await publisher.addReaction('-100', '10', 'eyes')
    expect(fake.callsOf('setMessageReaction')[0]?.params).toEqual({
      chat_id: '-100',
      message_id: 10,
      reaction: [{ type: 'emoji', emoji: '👀' }],
    })
  })

  it('does not fail when Telegram rejects the reaction', async () => {
    const { fake, publisher } = setup()
    fake.script('setMessageReaction', {
      status: 400,
      body: { ok: false, error_code: 400, description: 'REACTION_INVALID' },
    })
    await expect(publisher.addReaction('-100', '10', 'eyes')).resolves.toBeUndefined()
  })
})

describe('publishInThread', () => {
  it('replies to the thread root in HTML mode and records the bot message in the thread', async () => {
    const { fake, publisher, threads } = setup()
    await publisher.publishInThread({ channelId: '-100', threadTs: '40', text: 'a < b' })
    expect(fake.callsOf('sendMessage')[0]?.params).toEqual({
      chat_id: '-100',
      text: 'a &lt; b',
      parse_mode: 'HTML',
      reply_parameters: { message_id: 40, allow_sending_without_reply: true },
      link_preview_options: { is_disabled: true },
    })
    expect(threads.lookup('-100', '1000')).toBe('40')
  })

  it('chunks long text at 4096 characters, each chunk in the same chain', async () => {
    const { fake, publisher } = setup()
    const text = Array.from({ length: 300 }, (_, i) => `line ${i} ${'y'.repeat(30)}`).join('\n')
    await publisher.publishInThread({ channelId: '-100', threadTs: '40', text })
    const sent = fake.callsOf('sendMessage')
    expect(sent.length).toBeGreaterThan(1)
    for (const call of sent) {
      expect(String(call.params['text']).length).toBeLessThanOrEqual(4096)
      expect(call.params['reply_parameters']).toMatchObject({ message_id: 40 })
    }
  })

  it('waits out a 429 retry_after for a plain reply and retries once', async () => {
    const { fake, publisher, sleeps } = setup()
    fake.script('sendMessage', {
      status: 429,
      body: { ok: false, error_code: 429, parameters: { retry_after: 2 } },
    })
    await publisher.publishInThread({ channelId: '-100', threadTs: '40', text: 'x' })
    expect(sleeps).toEqual([2000])
    expect(fake.callsOf('sendMessage')).toHaveLength(2)
  })

  it('surfaces a rate-limited refusal as an unsent refusal with retryAt', async () => {
    const { fake, publisher } = setup()
    fake.script('sendMessage', {
      status: 429,
      body: { ok: false, error_code: 429, parameters: { retry_after: 3 } },
    })
    const error = await publishRefusal(publisher, {
      channelId: '-100',
      threadTs: '40',
      text: 'no',
    }).catch((e: unknown) => e)
    expect(error).toMatchObject({ retryAt: 3000 })
    expect(fake.callsOf('sendMessage')).toHaveLength(1)
  })
})
