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
    expect(loadConfig(validEnv).channels[0]).toMatchObject({ allowlist: [], admins: [] })
    const config = loadConfig({
      ...validEnv,
      LEARNN_TAG_ALLOWLIST: 'U123, W245',
      LEARNN_TAG_ADMINS: 'U999',
    })
    expect(config.channels[0]?.allowlist).toEqual(['U123', 'W245'])
    expect(config.channels[0]?.admins).toEqual(['U999'])
    expect(loadConfig({ ...validEnv, LEARNN_TAG_ALLOWLIST: '' }).channels[0]?.allowlist).toEqual([])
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
    expect(cfg.channels[0]?.channelId).toBe('C1')
  })

  const two = [
    { channelId: 'C1', repo: 'org/a' },
    { channelId: 'C2', repo: 'org/b', admins: ['U9'] },
  ]
  const base: NodeJS.ProcessEnv = { ...validEnv }
  delete base.LEARNN_TAG_CHANNEL_ID
  delete base.LEARNN_TAG_REPO

  it('loads two bindings from LEARNN_TAG_CHANNELS, each channel to its own repo', () => {
    const { channels } = loadConfig({ ...base, LEARNN_TAG_CHANNELS: JSON.stringify(two) })
    expect(channels.map(b => [b.channelId, b.repo])).toEqual([
      ['C1', 'org/a'],
      ['C2', 'org/b'],
    ])
    expect(channels[1]?.admins).toEqual(['U9'])
  })

  it('rejects a duplicate channel id with its path', () => {
    const dup = JSON.stringify([two[0], two[0]])
    expect(() => loadConfig({ ...base, LEARNN_TAG_CHANNELS: dup })).toThrowError(
      /channels.*1.*channelId/s,
    )
  })

  it('rejects malformed LEARNN_TAG_CHANNELS', () => {
    expect(() => loadConfig({ ...base, LEARNN_TAG_CHANNELS: '{' })).toThrowError(/JSON array/)
    expect(() => loadConfig({ ...base, LEARNN_TAG_CHANNELS: '{}' })).toThrowError(/JSON array/)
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
