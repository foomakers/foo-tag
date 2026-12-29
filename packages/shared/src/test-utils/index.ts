import { DEFAULT_SLACK_THREAD_FOLLOW_HOURS, type AppConfig } from '../config.js'

/** A complete, valid config for tests; override any slice via the argument. */
export function makeTestConfig(overrides: Partial<AppConfig> = {}): AppConfig {
  const base: AppConfig = {
    slack: {
      botToken: 'xoxb-test',
      appToken: 'xapp-test',
      signingSecret: 'secret-test',
      botUserId: 'U_BOT',
      botName: 'foo-tag',
    },
    channel: { botUserId: 'U_BOT', botName: 'foo-tag' },
    anthropic: { apiKey: 'sk-test', model: 'claude-test' },
    channels: [
      {
        channelId: 'C_FOO_TAG',
        repo: 'foomakers/foo-tag',
        allowlist: [],
        admins: [],
      },
    ],
    github: { token: 'ghp-test' },
    dbPath: ':memory:',
    slackThreadFollowHours: DEFAULT_SLACK_THREAD_FOLLOW_HOURS,
    admission: { minDiskBytes: 0, minMemoryBytes: 0 },
    commandAllowlist: [],
  }
  return { ...base, ...overrides }
}

/** Pipeline deps for a config whose channels are the linked ones. */
export const withChannels = (config: AppConfig) => ({
  config,
  channels: { isKnown: async (id: string) => config.channels.some(c => c.channelId === id) },
})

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
export { InMemorySecrets } from './in-memory-secrets.js'
