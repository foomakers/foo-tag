import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import {
  FakeConversationPublisher,
  InMemorySecrets,
  makeTestConfig,
} from '@learnn/shared/test-utils'
import { recordingProgress } from '@learnn/slack/test-utils'
import { openSqliteStorage } from '@learnn/storage-sqlite'

/** Module mocks as in worker-telegram.test.ts: the handler builds its own clients from the config. */
const h = vi.hoisted(() => ({
  boot: undefined as unknown,
  keys: undefined as unknown,
  posts: [] as string[],
}))
vi.mock('../bootstrap.js', () => ({
  createBootstrap: () => async () => h.boot,
  ssmSecrets: () => ({}),
}))
vi.mock('../ssm-secrets.js', async original => ({
  ...(await original<typeof import('../ssm-secrets.js')>()),
  ssmKeys: () => h.keys,
}))
vi.mock('@learnn/slack', async original => ({
  ...(await original<typeof import('@learnn/slack')>()),
  createSlackWebClients: (token: string) => {
    const publisher = new FakeConversationPublisher()
    const postQuestion = async () => `${h.posts.push(token)}`
    return {
      publisher: Object.assign(publisher, { postQuestion }),
      progress: recordingProgress().progress,
    }
  },
}))

const START = Date.UTC(2026, 0, 1)
const keys = new InMemorySecrets()
const { ports } = openSqliteStorage()

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'], now: START })
  vi.stubEnv('QUEUE_URL', 'https://sqs.us-east-1.amazonaws.com/000000000000/test.fifo')
  vi.stubEnv('KEYS_PATH', '/foo-tag/test/keys')
  vi.stubEnv('RUNNER_QUEUE_URL', undefined)
})
afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllEnvs()
})

const save = async (label: string) =>
  ports.config.putWorkspace({
    client: 'slack',
    botUserId: `U${label.toUpperCase()}`,
    botName: label,
    access: {
      botTokenRef: await keys.put('slack/bot-token', `xoxb-${label}`),
      signingSecretRef: await keys.put('slack/signing-secret', `${label}-signing`),
    },
  })

it('posts with the bot token in force: none, saved, then replaced (AC3)', async () => {
  const { handler } = await import('../worker.js')
  h.keys = keys
  h.boot = {
    config: {
      ...makeTestConfig({ channels: [{ channelId: 'C1', allowlist: ['U1'], admins: [] }] }),
      slack: undefined,
      anthropic: undefined,
      channel: { botUserId: '', botName: '' },
    },
    ports,
    env: {},
  }
  let n = 0
  const ask = () => {
    const confirmation = {
      teamId: 'T1',
      userId: 'U1',
      channelId: 'C1',
      threadTs: `${(n += 1)}.0`,
      tokenId: `t-${n}`,
      email: 'ada@example.com',
      expiresAt: Date.now() + 600_000,
    }
    return handler(
      { Records: [{ body: JSON.stringify({ kind: 'link-confirmation', confirmation }) }] } as never,
      { getRemainingTimeInMillis: () => 600_000 } as never,
    )
  }
  await expect(ask()).rejects.toThrow(/no chat client/)
  await save('one')
  await ask()
  await save('two')
  vi.setSystemTime(START + 60_000)
  await ask()
  expect(h.posts).toEqual(['xoxb-one', 'xoxb-two'])
})
