import { openDb, type Db } from '../db.js'
import type { AppConfig } from '../config.js'

/** Open a fresh in-memory SQLite database with the production schema applied. */
export function openTestDb(): Db {
  return openDb(':memory:')
}

/** A complete, valid config for tests; override any slice via the argument. */
export function makeTestConfig(overrides: Partial<AppConfig> = {}): AppConfig {
  const base: AppConfig = {
    slack: {
      botToken: 'xoxb-test',
      appToken: 'xapp-test',
      signingSecret: 'secret-test',
      botUserId: 'U_BOT',
      botName: 'learnn-tag',
    },
    channel: { botUserId: 'U_BOT', botName: 'learnn-tag' },
    anthropic: { apiKey: 'sk-test', model: 'claude-test' },
    channels: [
      {
        channelId: 'C_LEARNN_TAG',
        repo: 'learnn-com/learnn-tag',
        allowlist: [],
        admins: [],
      },
    ],
    github: { token: 'ghp-test' },
    dbPath: ':memory:',
    admission: { minDiskBytes: 0, minMemoryBytes: 0 },
    commandAllowlist: [],
  }
  return { ...base, ...overrides }
}

/** The first channel binding of a test config (throws when none). */
export function boundChannel(config: AppConfig): AppConfig['channels'][number] {
  const [binding] = config.channels
  if (!binding) throw new Error('test config has no channel binding')
  return binding
}
export {
  FakeConversationPublisher,
  FakeQuestionPublisher,
  FakeResultPublisher,
  makeChannelMessage,
} from './channel-fakes.js'
