import { describe, it, expect } from 'vitest'
import { loadConfig } from '../config.js'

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
})
