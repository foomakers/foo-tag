import { describe, expect, it } from 'vitest'
import { checkSubscription, subscriptionIds } from '../index.js'

describe('shared-use subscriptions', () => {
  it('offers only OpenCode Go and returns its entry without the credential', () => {
    expect(subscriptionIds).toEqual(['opencode-go'])
    expect(checkSubscription('opencode-go', 'service-account-secret')).toEqual({
      ok: true,
      provider: 'opencode-go',
    })
    expect(checkSubscription('opencode-go')).toEqual({ ok: true, provider: 'opencode-go' })
  })

  it.each([
    ['anthropic', 'claude-subscription'],
    ['claude', 'claude-subscription'],
    ['codex', 'chatgpt-subscription'],
    ['openai', 'chatgpt-subscription'],
    ['chatgpt', 'chatgpt-subscription'],
    ['unknown', 'not-on-shared-use-list'],
    ['toString', 'not-on-shared-use-list'],
  ])('names the refusal for %s without echoing input', (id, reason) => {
    expect(checkSubscription(id, 'service-account-secret')).toEqual({ ok: false, reason })
  })

  it('refuses a Claude subscription token even under a listed provider', () => {
    expect(checkSubscription('opencode-go', '  SK-ant-oat01-test-token  ')).toEqual({
      ok: false,
      reason: 'claude-subscription',
    })
  })
})
