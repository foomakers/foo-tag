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
