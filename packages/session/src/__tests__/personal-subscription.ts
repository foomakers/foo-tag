import type { AllowlistStore, ChatUser, IdentityLinkStore } from '@learnn/shared'

interface SubscriptionScope {
  user: ChatUser
  channelId: string
  accountId: string
  provider: 'claude-code' | 'codex'
  runId: string
}

interface SyntheticSignIn {
  accountId: string
  provider: SubscriptionScope['provider']
  expiresAt: number
}

interface SubscriptionStores {
  allowlist: Pick<AllowlistStore, 'isAllowed'>
  identityLinks: Pick<IdentityLinkStore, 'findByChatUser' | 'findByAccount'>
}

function scopeKey({ user, channelId, accountId, provider, runId }: SubscriptionScope) {
  return JSON.stringify([user.teamId, user.userId, channelId, accountId, provider, runId])
}

export function syntheticPersonalSubscriptions(
  { allowlist, identityLinks }: SubscriptionStores,
  now: () => number,
) {
  const signIns = new Map<string, { generation: number; expiresAt: number }>()

  async function memberGeneration({ user, channelId, accountId }: SubscriptionScope) {
    const [allowed, identity, owner] = await Promise.all([
      allowlist.isAllowed(channelId, user.userId),
      identityLinks.findByChatUser(user),
      identityLinks.findByAccount(user.teamId, accountId),
    ])
    if (
      allowed &&
      identity.account?.id === accountId &&
      owner?.teamId === user.teamId &&
      owner.userId === user.userId
    ) {
      return identity.generation
    }
  }

  return {
    async connect(scope: SubscriptionScope, { accountId, provider, expiresAt }: SyntheticSignIn) {
      if (accountId !== scope.accountId || provider !== scope.provider) return false
      const key = scopeKey(scope)
      const generation = await memberGeneration(scope)
      if (generation === undefined || !Number.isFinite(expiresAt) || expiresAt <= now()) {
        return false
      }
      signIns.set(key, { generation, expiresAt })
      return true
    },

    async take(scope: SubscriptionScope): Promise<'synthetic' | 'sign-in-required'> {
      const key = scopeKey(scope)
      const signIn = signIns.get(key)
      if (!signIn) return 'sign-in-required'
      const generation = await memberGeneration(scope)
      if (signIns.get(key) !== signIn) return 'sign-in-required'
      signIns.delete(key)
      return generation === signIn.generation && signIn.expiresAt > now()
        ? 'synthetic'
        : 'sign-in-required'
    },
  }
}
