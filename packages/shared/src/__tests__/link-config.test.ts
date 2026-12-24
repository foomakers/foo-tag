import { describe, expect, it } from 'vitest'
import { loadConfig, loadLinkConfig } from '../index.js'

const signingKey = 'k'.repeat(32)
const env = { LINK_SIGNING_KEY: signingKey, CONSOLE_URL: 'https://console.example/' }

describe('loadLinkConfig (#155)', () => {
  it('reads the key and the console address, with a 10-minute default', () => {
    expect(loadLinkConfig(env)).toEqual({
      signingKey,
      consoleUrl: 'https://console.example',
      ttlMs: 600_000,
    })
    expect(loadLinkConfig({ ...env, LINK_TTL_MINUTES: '5' })?.ttlMs).toBe(300_000)
  })

  it.each([
    ['no key', { ...env, LINK_SIGNING_KEY: undefined }],
    ['a short key', { ...env, LINK_SIGNING_KEY: 'short' }],
    ['no console', { ...env, CONSOLE_URL: undefined }],
    ['a console address that is not an https origin', { ...env, CONSOLE_URL: 'http://x.test/a' }],
    ['a bad duration', { ...env, LINK_TTL_MINUTES: '0' }],
  ])('disables linking with %s', (_, broken) => {
    expect(loadLinkConfig(broken)).toBeUndefined()
  })

  it('reaches the chat configuration, and a mistake never stops chat', () => {
    const chat = {
      SLACK_BOT_TOKEN: 'xoxb-1',
      SLACK_APP_TOKEN: 'xapp-1',
      SLACK_SIGNING_SECRET: 's',
      SLACK_BOT_USER_ID: 'U1',
      SLACK_BOT_NAME: 'foo-tag',
      ANTHROPIC_API_KEY: 'a',
      ANTHROPIC_MODEL: 'm',
      GITHUB_TOKEN: 'g',
      DB_PATH: ':memory:',
    }
    expect(loadConfig({ ...chat, ...env }).link?.signingKey).toBe(signingKey)
    expect(loadConfig({ ...chat, ...env, LINK_SIGNING_KEY: 'short' }).link).toBeUndefined()
  })
})
