import { describe, expect, it } from 'vitest'
import { telegramChannelLookup } from '../lookup.js'
import { FakeTelegram } from '../test-utils/index.js'

const bot = { botToken: '123456:ABC-def_GHI', botUserId: '42' }
const group = { id: -1001, type: 'supergroup', title: 'Release' }

type Reply = Parameters<FakeTelegram['script']>[1]
const ok = (result: unknown): Reply => ({ status: 200, body: { ok: true, result } })
const refused = (error_code: number, description: string): Reply => ({
  status: error_code,
  body: { ok: false, error_code, description },
})

function setup(chat: Reply, member: Reply = ok({ status: 'member' })) {
  const fake = new FakeTelegram()
  fake.script('getChat', chat)
  fake.script('getChatMember', member)
  return { fake, lookup: telegramChannelLookup(bot, fake.fetch) }
}

describe('telegram chat lookup', () => {
  it.each([
    [{ status: 'member' }],
    [{ status: 'administrator' }],
    [{ status: 'creator' }],
    [{ status: 'restricted', is_member: true }],
  ])('gives the title of a chat where the bot is %o', async member => {
    const { fake, lookup } = setup(ok(group), ok(member))
    expect(await lookup('-1001')).toEqual({ status: 'found', name: 'Release' })
    expect(fake.calls.map(c => [c.method, c.params])).toEqual([
      ['getChat', { chat_id: '-1001' }],
      ['getChatMember', { chat_id: '-1001', user_id: 42 }],
    ])
  })

  it.each<[string, Reply, Reply | undefined, string]>([
    ['a bot that left', ok(group), ok({ status: 'left' }), 'not-member'],
    ['a restricted bot outside', ok(group), ok({ status: 'restricted' }), 'not-member'],
    ['a kicked bot', refused(403, 'Forbidden: bot was kicked'), undefined, 'not-member'],
    ['an unknown chat', refused(400, 'Bad Request: chat not found'), undefined, 'unknown'],
    ['a broadcast channel', ok({ ...group, type: 'channel' }), undefined, 'unknown'],
    ['a refused token', refused(401, 'Unauthorized'), undefined, 'unreachable'],
    ['a rate limit', refused(429, 'Too Many Requests'), undefined, 'unreachable'],
    ['a network failure', { throws: new Error('down') }, undefined, 'unreachable'],
    ['a failure on the second call', ok(group), { throws: new Error('down') }, 'unreachable'],
  ])('maps %s', async (_, chat, member, status) => {
    expect(await setup(chat, member).lookup('-1001')).toEqual({ status })
  })

  it.each(['', '@release', '1001', 'C01', '-', '-1001 ', '-10a'])(
    'refuses the id %j before any call',
    async id => {
      const { fake, lookup } = setup(ok(group))
      expect(await lookup(id)).toEqual({ status: 'bad-id' })
      expect(fake.calls).toEqual([])
    },
  )
})
