import { describe, expect, it } from 'vitest'
import { TelegramApi, TelegramApiError } from '../api.js'
import { FakeTelegram } from '../test-utils/index.js'

const token = '123456:ABC-def_GHI'
const setup = () => {
  const fake = new FakeTelegram()
  const logs: string[] = []
  const api = new TelegramApi({
    token,
    fetch: fake.fetch,
    now: () => 1_000_000,
    log: line => logs.push(line),
  })
  return { fake, api, logs }
}

describe('TelegramApi', () => {
  it('calls the Bot API methods the adapter needs with JSON params', async () => {
    const { fake, api } = setup()
    await api.call('sendMessage', { chat_id: 1, text: 'hi' })
    await api.call('editMessageText', { chat_id: 1, message_id: 2, text: 'x' })
    await api.call('answerCallbackQuery', { callback_query_id: 'c' })
    await api.call('setMessageReaction', { chat_id: 1, message_id: 2 })
    await api.call('getUpdates', { offset: 0 })
    expect(fake.calls.map(c => c.method)).toEqual([
      'sendMessage',
      'editMessageText',
      'answerCallbackQuery',
      'setMessageReaction',
      'getUpdates',
    ])
    expect(fake.calls[0]?.params).toEqual({ chat_id: 1, text: 'hi' })
  })

  it('uploads a document as multipart', async () => {
    const { fake, api } = setup()
    await api.sendDocument({ chat_id: 1 }, { name: 'a.md', content: '# a' })
    const call = fake.callsOf('sendDocument')[0]
    expect(call?.files).toEqual([{ field: 'document', name: 'a.md', content: '# a' }])
    expect(call?.params).toMatchObject({ chat_id: '1' })
  })

  it('maps 429 to an unsent error carrying retryAt from retry_after', async () => {
    const { fake, api } = setup()
    fake.script('sendMessage', {
      status: 429,
      body: {
        ok: false,
        error_code: 429,
        description: 'Too Many Requests',
        parameters: { retry_after: 7 },
      },
    })
    const error = await api.call('sendMessage', {}).catch((e: unknown) => e)
    expect(error).toBeInstanceOf(TelegramApiError)
    expect(error).toMatchObject({ posted: false, retryAt: 1_000_000 + 7_000, code: 429 })
  })

  it('marks other API rejections as unsent without retryAt', async () => {
    const { fake, api } = setup()
    fake.script('sendMessage', {
      status: 400,
      body: { ok: false, error_code: 400, description: 'Bad Request: chat not found' },
    })
    const error = await api.call('sendMessage', {}).catch((e: unknown) => e)
    expect(error).toMatchObject({ posted: false, code: 400 })
    expect((error as TelegramApiError).retryAt).toBeUndefined()
  })

  it('never leaks the token through thrown errors, causes or logs', async () => {
    const { fake, api, logs } = setup()
    fake.script('getUpdates', {
      throws: new Error(`connect ECONNRESET https://api.telegram.org/bot${token}/getUpdates`),
    })
    fake.script('sendMessage', {
      status: 400,
      body: { ok: false, error_code: 400, description: `bad ${token}` },
    })
    for (const method of ['getUpdates', 'sendMessage']) {
      const error = (await api.call(method, {}).catch((e: unknown) => e)) as Error
      expect(error.message).not.toContain(token)
      expect(error.cause).toBeUndefined()
      expect(JSON.stringify({ ...error, stack: error.stack })).not.toContain(token)
    }
    expect(logs.join('\n')).not.toContain(token)
  })

  it('puts the token only in the request path', async () => {
    const { fake, api } = setup()
    await api.call('getMe')
    expect(fake.calls[0]?.url).toBe(`https://api.telegram.org/bot${token}/getMe`)
  })
})
