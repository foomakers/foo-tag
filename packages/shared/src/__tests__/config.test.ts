import { describe, it, expect } from 'vitest'
import { DEFAULT_MIN_DISK_BYTES, DEFAULT_MIN_MEMORY_BYTES, loadConfig } from '../config.js'

const validEnv = {
  SLACK_BOT_TOKEN: 'xoxb-1',
  SLACK_APP_TOKEN: 'xapp-1',
  SLACK_SIGNING_SECRET: 'sign-1',
  SLACK_BOT_USER_ID: 'U_BOT',
  SLACK_BOT_NAME: 'learnn-tag',
  ANTHROPIC_API_KEY: 'sk-1',
  ANTHROPIC_MODEL: 'claude-x',
  LEARNN_TAG_CHANNEL_ID: 'C1',
  LEARNN_TAG_REPO: 'org/repo',
  DB_PATH: '/tmp/x.db',
} satisfies NodeJS.ProcessEnv

describe('loadConfig', () => {
  it('defaults to empty grants and parses channel seed lists by Slack user ID', () => {
    expect(loadConfig(validEnv).channel).toMatchObject({ allowlist: [], admins: [] })
    const config = loadConfig({
      ...validEnv,
      LEARNN_TAG_ALLOWLIST: 'U123, W245',
      LEARNN_TAG_ADMINS: 'U999',
    })
    expect(config.channel.allowlist).toEqual(['U123', 'W245'])
    expect(config.channel.admins).toEqual(['U999'])
    expect(loadConfig({ ...validEnv, LEARNN_TAG_ALLOWLIST: '' }).channel.allowlist).toEqual([])
  })

  it.each(['alice', '@alice', '<@U123>', 'U1, alice', 'B123', 'U1 U2'])(
    'rejects invalid channel seeds such as %s',
    value => {
      expect(() => loadConfig({ ...validEnv, LEARNN_TAG_ADMINS: value })).toThrow(/admins/)
      expect(() => loadConfig({ ...validEnv, LEARNN_TAG_ALLOWLIST: value })).toThrow(/allowlist/)
    },
  )

  it('loads a complete, valid environment', () => {
    const cfg = loadConfig(validEnv)
    expect(cfg.slack.botUserId).toBe('U_BOT')
    expect(cfg.slack.botName).toBe('learnn-tag')
    expect(cfg.anthropic.model).toBe('claude-x')
    expect(cfg.channel.channelId).toBe('C1')
  })

  it('rejects a missing required value with the field path', () => {
    const withoutToken: NodeJS.ProcessEnv = { ...validEnv }
    delete withoutToken.SLACK_BOT_TOKEN
    expect(() => loadConfig(withoutToken)).toThrowError(/botToken/)
  })

  it('rejects an empty string value', () => {
    expect(() => loadConfig({ ...validEnv, ANTHROPIC_API_KEY: '' })).toThrowError(/apiKey/)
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
      LEARNN_TAG_TRACKER: 'linear',
      LINEAR_API_TOKEN: 'lin_1',
      LINEAR_TEAM_KEY: 'ENG',
    })
    expect(config.tracker).toBe('linear')
    expect(config.linear).toEqual({ token: 'lin_1', teamKey: 'ENG' })
  })

  it('requires the Linear token for a Linear tracker', () => {
    expect(() => loadConfig({ ...validEnv, LEARNN_TAG_TRACKER: 'linear' })).toThrow()
  })

  it('requires the Linear team key for a Linear tracker', () => {
    expect(() =>
      loadConfig({ ...validEnv, LEARNN_TAG_TRACKER: 'linear', LINEAR_API_TOKEN: 'lin_1' }),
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
    expect(() => loadConfig({ ...validEnv, LEARNN_TAG_TRACKER: 'github' }, 'linear')).toThrow(
      /LEARNN_TAG_TRACKER/,
    )
  })

  it('rejects an unknown tracker', () => {
    expect(() => loadConfig({ ...validEnv, LEARNN_TAG_TRACKER: 'jira' })).toThrow()
  })
})
