/** Only subscriptions approved for shared use in an environment. */
export const subscriptionIds = Object.freeze(['opencode-go'] as const)

type SubscriptionCheck =
  | { ok: true; provider: (typeof subscriptionIds)[number] }
  | { ok: false; reason: 'claude-subscription' | 'chatgpt-subscription' | 'not-on-shared-use-list' }

export function checkSubscription(id: string, credential = ''): SubscriptionCheck {
  if (id === 'anthropic' || id === 'claude' || /^sk-ant-oat/i.test(credential.trim()))
    return { ok: false, reason: 'claude-subscription' }
  if (id === 'codex' || id === 'openai' || id === 'chatgpt')
    return { ok: false, reason: 'chatgpt-subscription' }
  const provider = subscriptionIds.find(value => value === id)
  return provider ? { ok: true, provider } : { ok: false, reason: 'not-on-shared-use-list' }
}
