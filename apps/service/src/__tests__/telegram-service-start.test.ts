import { afterEach, describe, expect, it, vi } from 'vitest'
import { FakeTelegram } from '@learnn/telegram/test-utils'

const h = vi.hoisted(() => ({ slackStarted: 0, config: {} as Record<string, unknown> }))

vi.mock('@learnn/shared', async importOriginal => {
  const actual = await importOriginal<typeof import('@learnn/shared')>()
  return { ...actual, loadConfig: () => h.config as ReturnType<typeof actual.loadConfig> }
})
vi.mock('@learnn/slack', async importOriginal => {
  const actual = await importOriginal<typeof import('@learnn/slack')>()
  return {
    ...actual,
    createSlackApp: () => ({
      app: { start: async () => void h.slackStarted++ },
      publisher: { publishInThread: async () => undefined },
    }),
  }
})
vi.mock('../operations.js', () => ({
  bootOperations: async () => ({ replayed: [], blocked: [], skipped: [] }),
}))

const slack = {
  botToken: 'xoxb-test',
  appToken: 'xapp-test',
  signingSecret: 'secret-test',
  botUserId: 'U_BOT',
  botName: 'learnn-tag',
}
const telegram = { botToken: '123:tg', botUserId: '99', botName: 'learnn_tag_bot' }
const base = {
  anthropic: { apiKey: 'sk-test', model: 'claude-test' },
  channels: [{ channelId: '-100123', repo: 'learnn-com/learnn-tag', allowlist: [], admins: [] }],
  github: { token: 'ghp-test' },
  dbPath: ':memory:',
  commandAllowlist: [],
}

async function boot(config: Record<string, unknown>) {
  const fake = new FakeTelegram()
  vi.stubGlobal('fetch', fake.fetch)
  h.slackStarted = 0
  h.config = config
  vi.resetModules()
  await import('../main.js')
  return fake
}

afterEach(() => vi.unstubAllGlobals())

describe('service start by configured client', () => {
  it('runs with Telegram only: polls, never builds Slack', async () => {
    const fake = await boot({ ...base, telegram, channel: telegram })
    await vi.waitFor(() => expect(fake.callsOf('getUpdates').length).toBeGreaterThan(0))
    fake.hold()
    expect(h.slackStarted).toBe(0)
    expect(fake.calls.every(call => call.url.includes('/bot123:tg/'))).toBe(true)
  })

  it('runs both adapters when both are configured', async () => {
    const fake = await boot({ ...base, slack, telegram, channel: slack })
    await vi.waitFor(() => expect(fake.callsOf('getUpdates').length).toBeGreaterThan(0))
    fake.hold()
    expect(h.slackStarted).toBe(1)
  })
})
