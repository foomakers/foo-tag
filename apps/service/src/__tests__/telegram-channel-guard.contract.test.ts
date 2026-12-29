import { describe, expect, it } from 'vitest'
import { createLogger } from '@learnn/shared'
import { makeTestConfig, withChannels } from '@learnn/shared/test-utils'
import { SqliteInputStore, openSqliteStorage } from '@learnn/storage-sqlite'
import { FakeGitHubBacklogApi } from '@learnn/connectors/test-utils'
import { handleMention } from '@learnn/session'
import { scriptCoordinator } from '@learnn/session/test-utils'
import {
  TelegramApi,
  TelegramConversationPublisher,
  createUpdateHandler,
  type TgUpdate,
} from '@learnn/telegram'
import { FakeTelegram } from '@learnn/telegram/test-utils'

const logger = createLogger('silent')
const BOUND = '-100123'

/** AC3 over the real pipeline: Telegram transport mapping + core refusal rules on one database. */
function wire(allowed: boolean) {
  const { db, ports } = openSqliteStorage()
  const fake = new FakeTelegram()
  const api = new TelegramApi({ token: '1:t', fetch: fake.fetch })
  const { threads } = ports.telegram
  const publisher = new TelegramConversationPublisher(api, threads)
  const inputs = new SqliteInputStore(db)
  const config = makeTestConfig({
    channels: [{ channelId: BOUND, repo: 'o/a', allowlist: [], admins: [] }],
  })
  const anthropic = scriptCoordinator({
    verdict: { verdict: 'answerable', confidence: 'high' },
    answer: 'the answer',
  })
  const handle = createUpdateHandler({
    bot: { botUserId: '99', botName: 'bot' },
    threads,
    process: (message, ack) =>
      handleMention(
        {
          ...withChannels(config),
          allowlist: { isAllowed: () => allowed },
          inputs,
          anthropic,
          publisher,
          backlog: new FakeGitHubBacklogApi(),
          logger,
        },
        message,
        ack,
      ),
    acknowledge: async () => {},
  })
  const mention = (chatId: number): TgUpdate => ({
    update_id: 1,
    message: {
      message_id: 10,
      chat: { id: chatId },
      from: { id: 7 },
      text: '@bot what is up',
      entities: [{ type: 'mention', offset: 0, length: 4 }],
    },
  })
  return { fake, inputs, handle, mention }
}

describe('telegram channel guard (AC3)', () => {
  it('takes no action for a mention in an unbound chat', async () => {
    const { fake, inputs, handle, mention } = wire(true)
    await handle(mention(-999))
    expect(fake.callsOf('sendMessage')).toEqual([])
    expect(await inputs.count()).toBe(0)
  })

  it('answers in the same reply chain for an allowlisted user in a bound chat', async () => {
    const { fake, handle, mention } = wire(true)
    await handle(mention(Number(BOUND)))
    const sent = fake.callsOf('sendMessage')
    expect(sent.map(c => c.params['text'])).toEqual(['the answer'])
    expect(sent[0]?.params['reply_parameters']).toMatchObject({ message_id: 10 })
  })

  it('runs no job for a non-allowlisted user', async () => {
    const { fake, inputs, handle, mention } = wire(false)
    await handle(mention(Number(BOUND)))
    expect(await inputs.count()).toBe(0)
    expect(fake.callsOf('sendMessage').map(c => c.params['text'])).not.toContain('the answer')
  })
})
