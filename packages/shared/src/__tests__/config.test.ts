import { describe, it, expect } from 'vitest'
import {
  DEFAULT_MIN_DISK_BYTES,
  DEFAULT_MIN_MEMORY_BYTES,
  hostConfig,
  loadConfig,
} from '../config.js'

const validEnv = {
  SLACK_BOT_TOKEN: 'xoxb-1',
  SLACK_APP_TOKEN: 'xapp-1',
  SLACK_SIGNING_SECRET: 'sign-1',
  SLACK_BOT_USER_ID: 'U_BOT',
  SLACK_BOT_NAME: 'foo-tag',
  ANTHROPIC_API_KEY: 'sk-1',
  ANTHROPIC_MODEL: 'claude-x',
  FOO_TAG_CHANNEL_ID: 'C1',
  FOO_TAG_REPO: 'org/repo',
  DB_PATH: '/tmp/x.db',
} satisfies NodeJS.ProcessEnv

describe('loadConfig', () => {
  it('defaults the Slack follow window to 24 hours and accepts an override', () => {
    expect(loadConfig(validEnv).slackThreadFollowHours).toBe(24)
    expect(loadConfig({ ...validEnv, SLACK_THREAD_FOLLOW_HOURS: '2' }).slackThreadFollowHours).toBe(
      2,
    )
  })

  it.each(['', ' ', '0', '-1', 'Infinity', 'abc'])(
    'rejects invalid Slack follow duration %j',
    duration => {
      expect(() => loadConfig({ ...validEnv, SLACK_THREAD_FOLLOW_HOURS: duration })).toThrow(
        /slackThreadFollowHours/,
      )
    },
  )

  it('accepts Foo Tag configuration and prefers it over legacy keys', () => {
    const cfg = loadConfig({
      ...validEnv,
      FOO_TAG_CHANNEL_ID: 'C_NEW',
      FOO_TAG_REPO: 'new/repo',
      LEARNN_TAG_CHANNEL_ID: 'C_OLD',
      LEARNN_TAG_REPO: 'old/repo',
    })
    expect(cfg.channels[0]).toMatchObject({ channelId: 'C_NEW', repo: 'new/repo' })
    expect(
      loadConfig({
        ...validEnv,
        FOO_TAG_CHANNEL_ID: undefined,
        FOO_TAG_REPO: undefined,
        LEARNN_TAG_CHANNEL_ID: 'C_OLD',
        LEARNN_TAG_REPO: 'old/repo',
      }).channels[0],
    ).toMatchObject({ channelId: 'C_OLD', repo: 'old/repo' })
  })

  it('defaults to empty grants and parses channel seed lists by Slack user ID', () => {
    expect(loadConfig(validEnv).channels[0]).toMatchObject({ allowlist: [], admins: [] })
    const config = loadConfig({
      ...validEnv,
      FOO_TAG_ALLOWLIST: 'U123, W245',
      FOO_TAG_ADMINS: 'U999',
    })
    expect(config.channels[0]?.allowlist).toEqual(['U123', 'W245'])
    expect(config.channels[0]?.admins).toEqual(['U999'])
    expect(loadConfig({ ...validEnv, FOO_TAG_ALLOWLIST: '' }).channels[0]?.allowlist).toEqual([])
  })

  it.each(['alice', '@alice', '<@U123>', 'U1, alice', 'B123', 'U1 U2'])(
    'rejects invalid channel seeds such as %s',
    value => {
      expect(() => loadConfig({ ...validEnv, FOO_TAG_ADMINS: value })).toThrow(/admins/)
      expect(() => loadConfig({ ...validEnv, FOO_TAG_ALLOWLIST: value })).toThrow(/allowlist/)
    },
  )

  it('loads a complete, valid environment', () => {
    const cfg = loadConfig(validEnv)
    expect(cfg.slack?.botUserId).toBe('U_BOT')
    expect(cfg.slack?.botName).toBe('foo-tag')
    expect(cfg.anthropic.model).toBe('claude-x')
    expect(cfg.channels[0]?.channelId).toBe('C1')
  })

  const two = [
    { channelId: 'C1', repo: 'org/a' },
    { channelId: 'C2', repo: 'org/b', admins: ['U9'] },
  ]
  const base: NodeJS.ProcessEnv = { ...validEnv }
  delete base.FOO_TAG_CHANNEL_ID
  delete base.FOO_TAG_REPO

  it('accepts a chat-only channel alongside a bound one', () => {
    const chat = { channelId: 'C3', allowlist: ['U3'], admins: [] }
    const channels = JSON.stringify([chat, two[0]])
    expect(loadConfig({ ...base, FOO_TAG_CHANNELS: channels }).channels[0]).toStrictEqual(chat)
  })

  it('still requires a repository for a legacy single channel', () => {
    expect(() => loadConfig({ ...base, FOO_TAG_CHANNEL_ID: 'C1' })).toThrow(/repo/)
  })

  it('loads two bindings from FOO_TAG_CHANNELS, each channel to its own repo', () => {
    const { channels } = loadConfig({ ...base, FOO_TAG_CHANNELS: JSON.stringify(two) })
    expect(channels.map(b => [b.channelId, b.repo])).toEqual([
      ['C1', 'org/a'],
      ['C2', 'org/b'],
    ])
    expect(channels[1]?.admins).toEqual(['U9'])
  })

  it('rejects a duplicate channel id with its path', () => {
    const dup = JSON.stringify([two[0], two[0]])
    expect(() => loadConfig({ ...base, FOO_TAG_CHANNELS: dup })).toThrowError(
      /channels.*1.*channelId/s,
    )
  })

  it('rejects malformed FOO_TAG_CHANNELS', () => {
    expect(() => loadConfig({ ...base, FOO_TAG_CHANNELS: '{' })).toThrowError(/JSON array/)
    expect(() => loadConfig({ ...base, FOO_TAG_CHANNELS: '{}' })).toThrowError(/JSON array/)
  })

  it('starts with zero bindings', () => {
    expect(loadConfig(base).channels).toEqual([])
  })

  it('rejects a missing required value with the field path', () => {
    const withoutToken: NodeJS.ProcessEnv = { ...validEnv }
    delete withoutToken.SLACK_BOT_TOKEN
    expect(() => loadConfig(withoutToken)).toThrowError(/botToken/)
  })

  it('rejects an empty string value', () => {
    expect(() => loadConfig({ ...validEnv, SLACK_BOT_TOKEN: '' })).toThrowError(/botToken/)
  })

  it('defaults the admission thresholds and accepts overrides', () => {
    expect(loadConfig(validEnv).admission).toEqual({
      minDiskBytes: DEFAULT_MIN_DISK_BYTES,
      minMemoryBytes: DEFAULT_MIN_MEMORY_BYTES,
    })
    const cfg = loadConfig({
      ...validEnv,
      ADMISSION_MIN_DISK_BYTES: '10',
      ADMISSION_MIN_MEMORY_BYTES: '20',
    })
    expect(cfg.admission).toEqual({ minDiskBytes: 10, minMemoryBytes: 20 })
  })

  it.each([
    ['ADMISSION_MIN_DISK_BYTES', 'minDiskBytes'],
    ['ADMISSION_MIN_MEMORY_BYTES', 'minMemoryBytes'],
  ])('rejects empty or whitespace-only %s but accepts an explicit zero', (key, field) => {
    for (const blank of ['', ' \t ']) {
      expect(() => loadConfig({ ...validEnv, [key]: blank })).toThrowError(new RegExp(field))
    }
    expect(loadConfig({ ...validEnv, [key]: '0' }).admission).toHaveProperty(field, 0)
  })

  it('rejects an invalid admission threshold', () => {
    expect(() => loadConfig({ ...validEnv, ADMISSION_MIN_DISK_BYTES: '-1' })).toThrowError(
      /minDiskBytes/,
    )
    expect(() => loadConfig({ ...validEnv, ADMISSION_MIN_MEMORY_BYTES: 'abc' })).toThrowError(
      /minMemoryBytes/,
    )
  })
})

describe('loadConfig tracker', () => {
  it('leaves the tracker unset (GitHub) by default', () => {
    expect(loadConfig(validEnv).tracker).toBeUndefined()
  })

  it('parses a Linear tracker with its token and team key', () => {
    const config = loadConfig({
      ...validEnv,
      FOO_TAG_TRACKER: 'linear',
      LINEAR_API_TOKEN: 'lin_1',
      LINEAR_TEAM_KEY: 'ENG',
    })
    expect(config.tracker).toBe('linear')
    expect(config.linear).toEqual({ token: 'lin_1', teamKey: 'ENG' })
  })

  it('requires the Linear token for a Linear tracker', () => {
    expect(() => loadConfig({ ...validEnv, FOO_TAG_TRACKER: 'linear' })).toThrow()
  })

  it('requires the Linear team key for a Linear tracker', () => {
    expect(() =>
      loadConfig({ ...validEnv, FOO_TAG_TRACKER: 'linear', LINEAR_API_TOKEN: 'lin_1' }),
    ).toThrow(/LINEAR_TEAM_KEY/)
  })

  it('follows a repo-declared Linear tracker with env unset: team key and token required', () => {
    expect(() => loadConfig(validEnv, 'linear')).toThrow(/LINEAR_TEAM_KEY|LINEAR_API_TOKEN/)
    const config = loadConfig(
      { ...validEnv, LINEAR_API_TOKEN: 'l', LINEAR_TEAM_KEY: 'ENG' },
      'linear',
    )
    expect(config.tracker).toBe('linear')
  })

  it('lets the repo declaration win over an unset env, and fails fast on a mismatch', () => {
    expect(loadConfig(validEnv, 'github').tracker).toBe('github')
    expect(() => loadConfig({ ...validEnv, FOO_TAG_TRACKER: 'github' }, 'linear')).toThrow(
      /FOO_TAG_TRACKER/,
    )
  })

  it('rejects an unknown tracker', () => {
    expect(() => loadConfig({ ...validEnv, FOO_TAG_TRACKER: 'jira' })).toThrow()
  })

  it('requires Linear credentials when any binding is tracked by Linear', () => {
    const channels = JSON.stringify([
      { channelId: 'C1', repo: 'o/a', tracker: 'linear' },
      { channelId: 'C2', repo: 'o/b' },
    ])
    expect(() => loadConfig({ ...validEnv, FOO_TAG_CHANNELS: channels })).toThrow(/LINEAR/)
    const cfg = loadConfig({
      ...validEnv,
      FOO_TAG_CHANNELS: channels,
      LINEAR_API_TOKEN: 't',
      LINEAR_TEAM_KEY: 'ENG',
    })
    expect(cfg.channels.map(c => c.tracker)).toEqual(['linear', undefined])
  })
})

describe('loadConfig client matrix', () => {
  const slackKeys = Object.keys(validEnv).filter(k => k.startsWith('SLACK_'))
  const telegram = {
    TELEGRAM_BOT_TOKEN: '123:tg-secret',
    TELEGRAM_BOT_USER_ID: '123',
    TELEGRAM_BOT_NAME: 'learnn_tag_bot',
  }
  const withoutSlack: NodeJS.ProcessEnv = { ...validEnv }
  for (const key of slackKeys) delete withoutSlack[key]
  delete withoutSlack.FOO_TAG_CHANNEL_ID
  delete withoutSlack.FOO_TAG_REPO

  it('accepts Telegram only, exposing the neutral channel identity', () => {
    const cfg = loadConfig({ ...withoutSlack, ...telegram })
    expect(cfg.slack).toBeUndefined()
    expect(cfg.telegram?.botToken).toBe('123:tg-secret')
    expect(cfg.channel).toEqual({ botUserId: '123', botName: 'learnn_tag_bot' })
  })

  it('keeps Slack only valid, channel from Slack', () => {
    expect(loadConfig(validEnv).telegram).toBeUndefined()
    expect(loadConfig(validEnv).channel).toEqual({ botUserId: 'U_BOT', botName: 'foo-tag' })
  })

  it('accepts both, channel identity from Slack', () => {
    const cfg = loadConfig({ ...validEnv, ...telegram })
    expect(cfg.slack).toBeDefined()
    expect(cfg.telegram).toBeDefined()
    expect(cfg.channel.botName).toBe('foo-tag')
  })

  it('accepts no client at all: the console connects one later (#174)', () => {
    const cfg = loadConfig(withoutSlack)
    expect([cfg.slack, cfg.telegram]).toEqual([undefined, undefined])
    expect(cfg.channel).toEqual({ botUserId: '', botName: '' })
  })

  it('a host still needs a client: it has no console (#174)', () => {
    expect(() => hostConfig(loadConfig(withoutSlack))).toThrow(/SLACK_.*TELEGRAM_/)
    expect(hostConfig(loadConfig({ ...withoutSlack, ...telegram })).telegram).toBeDefined()
    expect(hostConfig(loadConfig(validEnv))).toEqual(loadConfig(validEnv))
  })

  it('rejects a half-configured Telegram with the field path', () => {
    const rest: NodeJS.ProcessEnv = { ...telegram }
    delete rest.TELEGRAM_BOT_TOKEN
    expect(() => loadConfig({ ...validEnv, ...rest })).toThrow(/botToken/)
  })

  it('seeds Telegram chats by numeric user id and Slack chats by Slack id', () => {
    const bindings = JSON.stringify([
      { channelId: '-100123', repo: 'o/a', allowlist: ['42'], admins: ['7'] },
      { channelId: 'C1', repo: 'o/b', allowlist: ['U1'] },
    ])
    const cfg = loadConfig({ ...validEnv, ...telegram, FOO_TAG_CHANNELS: bindings })
    expect(cfg.channels[0]?.allowlist).toEqual(['42'])
    const bad = JSON.stringify([{ channelId: '-100123', repo: 'o/a', allowlist: ['U1'] }])
    expect(() => loadConfig({ ...validEnv, ...telegram, FOO_TAG_CHANNELS: bad })).toThrow(
      /allowlist/,
    )
  })
})

describe('loadConfig without a provider key (#174)', () => {
  const withoutProvider: NodeJS.ProcessEnv = {
    ...validEnv,
    ANTHROPIC_API_KEY: undefined,
    ANTHROPIC_MODEL: undefined,
  }

  it('accepts neither key nor model: the console adds the first provider', () => {
    const cfg = loadConfig(withoutProvider)
    expect([cfg.anthropic, cfg.openai, cfg.openrouter]).toEqual([undefined, undefined, undefined])
    expect(cfg.providers).toBeUndefined()
  })

  it.each([undefined, '', '  '])('keeps the model listed when the key is %j', key => {
    const cfg = loadConfig({ ...validEnv, ANTHROPIC_API_KEY: key })
    expect(cfg.anthropic).toBeUndefined()
    expect(cfg.providers?.defaultModel).toBe('claude-x')
  })

  it('rejects a key without its model', () => {
    expect(() => loadConfig({ ...withoutProvider, ANTHROPIC_API_KEY: 'sk-1' })).toThrow(/model/)
  })

  it('a host still needs the Anthropic key', () => {
    expect(() => hostConfig(loadConfig(withoutProvider))).toThrow(/ANTHROPIC_API_KEY/)
  })
})

describe('GitHub App configuration', () => {
  const legacy = {
    ...validEnv,
    GITHUB_TOKEN: 'legacy',
    GITHUB_ISSUES_WRITE_TOKEN: 'write',
    ANTHROPIC_GITHUB_READ_TOKEN: 'mount',
  }

  it('keeps token mode until the app is configured', () => {
    expect(loadConfig(legacy).github).toEqual({
      token: 'legacy',
      mountToken: 'mount',
      issueWriteToken: 'write',
    })
    expect(
      loadConfig({
        ...legacy,
        GITHUB_APP_ID: '123',
        GITHUB_APP_PRIVATE_KEY: 'first\\nsecond',
      }).github,
    ).toEqual({ app: { id: '123', privateKey: 'first\nsecond' } })
  })

  it.each([
    [{ GITHUB_APP_ID: '123' }, 'GITHUB_APP_PRIVATE_KEY'],
    [{ GITHUB_APP_PRIVATE_KEY: 'key' }, 'GITHUB_APP_ID'],
    [{ GITHUB_APP_ID: 'bad', GITHUB_APP_PRIVATE_KEY: 'key' }, 'GITHUB_APP_ID'],
    [{ GITHUB_APP_ID: '123', GITHUB_APP_PRIVATE_KEY: ' ' }, 'GITHUB_APP_PRIVATE_KEY'],
  ] as const)('rejects partial or malformed credentials without falling back (%s)', (env, name) => {
    expect(() => loadConfig({ ...legacy, ...env })).toThrow(name)
  })
})

describe('loadConfig providers', () => {
  const keys = { OPENAI_API_KEY: 'sk-openai-1', OPENROUTER_API_KEY: 'sk-or-1' }
  const anthropic = { id: 'claude-x', provider: 'anthropic' }
  const openai = { id: 'gpt-x', provider: 'openai', inputLimit: 1000 }
  const openrouter = { id: 'vendor/m', provider: 'openrouter', inputLimit: 500, effort: true }
  const settings = (s: object) =>
    JSON.stringify({ models: [anthropic], defaultModel: 'claude-x', ...s })
  const load = (s: object, extra: NodeJS.ProcessEnv = keys) =>
    loadConfig({ ...validEnv, ...extra, FOO_TAG_PROVIDERS: settings(s) })

  it('reads keys and the three providers from the environment', () => {
    const cfg = load({
      models: [anthropic, openai, openrouter],
      defaultModel: 'gpt-x',
      defaultEffort: 'high',
    })
    expect(cfg.openai?.apiKey).toBe('sk-openai-1')
    expect(cfg.openrouter?.apiKey).toBe('sk-or-1')
    expect(cfg.providers).toEqual({
      models: [anthropic, openai, openrouter],
      defaultModel: 'gpt-x',
      defaultEffort: 'high',
    })
  })

  it('derives one Anthropic model from ANTHROPIC_MODEL when settings are unset', () => {
    const cfg = loadConfig(validEnv)
    expect(cfg.providers?.defaultModel).toBe('claude-x')
    expect(cfg.providers?.models).toHaveLength(1)
    expect(cfg.providers?.models[0]).toMatchObject({ id: 'claude-x', provider: 'anthropic' })
    expect(cfg.providers?.models[0]?.effort ?? false).toBe(false)
    expect(cfg.providers?.defaultEffort).toBeUndefined()
    expect(cfg.openai).toBeUndefined()
    expect(cfg.openrouter).toBeUndefined()
  })

  it('leaves config.anthropic unchanged', () => {
    const expected = { apiKey: 'sk-1', model: 'claude-x' }
    expect(loadConfig(validEnv).anthropic).toEqual(expected)
    expect(load({ models: [anthropic, openai], defaultModel: 'gpt-x' }).anthropic).toEqual(expected)
  })

  it.each(['', '  '])('treats a blank key (%j) as provider off', blank => {
    const env = { OPENAI_API_KEY: blank, OPENROUTER_API_KEY: blank }
    expect(load({}, env).openai).toBeUndefined()
    expect(load({}, env).openrouter).toBeUndefined()
    expect(() => load({ models: [anthropic, openai] }, env)).toThrow(/openai/)
  })

  it.each([
    ['duplicate model id', { models: [anthropic, { ...openai, id: 'claude-x' }] }, /duplicate/],
    ['default not listed', { defaultModel: 'nope' }, /defaultModel/],
    ['no models', { models: [] }, /models/],
    ['unknown effort', { defaultEffort: 'max' }, /defaultEffort/],
    ['unknown provider', { models: [{ id: 'm', provider: 'x' }], defaultModel: 'm' }, /provider/],
    [
      'non-Anthropic without input limit',
      { models: [anthropic, { id: 'gpt-x', provider: 'openai' }] },
      /inputLimit/,
    ],
    [
      'non-positive input limit',
      { models: [anthropic, { ...openai, inputLimit: 0 }] },
      /inputLimit/,
    ],
    ['unknown field', { extra: 1 }, /extra/],
  ])('rejects %s', (_name, s, field) => {
    expect(() => load(s)).toThrow(field)
  })

  it('rejects a model listed for a provider without a key', () => {
    expect(() => load({ models: [anthropic, openai] }, {})).toThrow(/openai/)
    expect(() => load({ models: [anthropic, openrouter] }, { OPENAI_API_KEY: 'k' })).toThrow(
      /openrouter/,
    )
  })

  it('rejects a key-looking field in the settings without echoing it', () => {
    const secret = 'sk-LEAKED-123'
    const attempts = [
      { apiKey: secret },
      { models: [{ ...anthropic, apiKey: secret }] },
      { models: [anthropic, { ...openai, apiKey: secret }], defaultModel: 'gpt-x' },
    ]
    for (const s of attempts) {
      const err = String(expectThrown(() => load(s)))
      expect(err).toMatch(/apiKey/)
      expect(err).not.toContain(secret)
    }
  })

  it('never puts the raw value or a key in error text', () => {
    const marker = 'RAW-MARKER-9'
    const bad = [
      loadConfig.bind(null, { ...validEnv, FOO_TAG_PROVIDERS: `{${marker}` }),
      () => load({ defaultModel: marker }),
      () => load({ defaultEffort: marker }),
      () => load({ models: [anthropic, { ...openai, id: marker }] }, {}),
      () => load({ models: [anthropic, { ...openai, id: marker, inputLimit: marker }] }),
    ]
    for (const run of bad) {
      const err = String(expectThrown(run))
      expect(err).not.toContain(marker)
      for (const key of ['sk-1', 'sk-openai-1', 'sk-or-1']) expect(err).not.toContain(key)
    }
    expect(String(expectThrown(bad[0]!))).toMatch(/FOO_TAG_PROVIDERS/)
  })
})

function expectThrown(run: () => unknown): unknown {
  try {
    run()
  } catch (e) {
    return e instanceof Error ? e.message : e
  }
  throw new Error('expected to throw')
}

describe('loadConfig connectors', () => {
  const linear = { id: 'linear', preset: 'linear', keyRef: 'LINEAR_MCP_KEY' }
  const load = (connectors: unknown, enabled?: string[]) =>
    loadConfig({
      ...validEnv,
      FOO_TAG_CONNECTORS: typeof connectors === 'string' ? connectors : JSON.stringify(connectors),
      FOO_TAG_CHANNELS: JSON.stringify([{ channelId: 'C1', connectors: enabled }]),
    })

  it('loads definitions and the ids each channel enables', () => {
    const config = load([linear], ['linear'])
    expect(config.connectors).toEqual([linear])
    expect(config.channels[0]?.connectors).toEqual(['linear'])
  })

  it('leaves the configuration unchanged when no Connector is defined', () => {
    const config = loadConfig(validEnv)
    expect(config).not.toHaveProperty('connectors')
    expect(config.channels[0]).not.toHaveProperty('connectors')
  })

  it('rejects a channel enabling an unknown Connector id', () => {
    expect(() => load([linear], ['linear', 'crm'])).toThrow(/unknown connector crm.*C1/)
    expect(() => load([], ['linear'])).toThrow(/unknown connector linear/)
  })

  it('rejects duplicate Connector ids', () => {
    expect(() => load([linear, linear])).toThrow(/duplicate connector linear/)
  })

  it('rejects a definition carrying a secret', () => {
    expect(() => load([{ ...linear, key: 'lin_api_1' }])).toThrow()
  })

  it.each(['{', '{}'])('rejects %s: it must be a JSON array', raw => {
    expect(() => load(raw)).toThrow(/FOO_TAG_CONNECTORS must be a JSON array/)
  })
})
