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
  runId: string
  signInGeneration: number
  providerAccountId: string
  expiresAt: number
}

interface SubscriptionStores {
  allowlist: Pick<AllowlistStore, 'isAllowed'>
  identityLinks: Pick<IdentityLinkStore, 'findByChatUser' | 'findByAccount'>
}

function scopeKey({ user, channelId, accountId, provider, runId }: SubscriptionScope) {
  return JSON.stringify([user.teamId, user.userId, channelId, accountId, provider, runId])
}

function isFor(evidence: SyntheticSignIn, scope: SubscriptionScope, signInGeneration: number) {
  return (
    evidence.accountId === scope.accountId &&
    evidence.provider === scope.provider &&
    evidence.runId === scope.runId &&
    evidence.signInGeneration === signInGeneration
  )
}

async function memberGeneration(
  { allowlist, identityLinks }: SubscriptionStores,
  { user, channelId, accountId }: SubscriptionScope,
) {
  try {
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
  } catch {
    return undefined
  }
}

export function syntheticPersonalSubscriptions(stores: SubscriptionStores, now: () => number) {
  const signIns = new Map<
    string,
    { generation: number; providerAccountId: string; expiresAt: number }
  >()
  const spentScopes = new Set<string>()
  const connecting = new Map<string, symbol>()
  const signInGenerations = new Map<string, number>()
  return {
    async connect(scope: SubscriptionScope, evidence: SyntheticSignIn) {
      const key = scopeKey(scope)
      if (!isFor(evidence, scope, signInGenerations.get(key) ?? 0)) return false
      const { providerAccountId, expiresAt } = evidence
      const attempt = Symbol()
      connecting.set(key, attempt)
      const generation = await memberGeneration(stores, scope)
      if (connecting.get(key) !== attempt) return false
      connecting.delete(key)
      if (spentScopes.has(key) || generation === undefined) return false
      if (!Number.isFinite(expiresAt) || expiresAt <= now()) return false
      signIns.set(key, { generation, providerAccountId, expiresAt })
      return true
    },

    async take(
      scope: SubscriptionScope,
    ): Promise<{ status: 'synthetic'; providerAccountId: string } | 'sign-in-required'> {
      const key = scopeKey(scope)
      const signIn = signIns.get(key)
      if (!signIn) return 'sign-in-required'
      const generation = await memberGeneration(stores, scope)
      if (signIns.get(key) !== signIn) return 'sign-in-required'
      signIns.delete(key)
      spentScopes.add(key)
      return generation === signIn.generation && signIn.expiresAt > now()
        ? { status: 'synthetic', providerAccountId: signIn.providerAccountId }
        : 'sign-in-required'
    },

    disconnect(scope: SubscriptionScope) {
      const key = scopeKey(scope)
      signInGenerations.set(key, (signInGenerations.get(key) ?? 0) + 1)
      connecting.delete(key)
      signIns.delete(key)
    },
  }
}
