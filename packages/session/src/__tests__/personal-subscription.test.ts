import type { AllowlistStore, IdentityLinkStore } from '@learnn/shared'
import { describe, expect, it } from 'vitest'
import { syntheticPersonalSubscriptions } from './personal-subscription.js'

const alice = { teamId: 'workspace', userId: 'alice' }
const bob = { teamId: 'workspace', userId: 'bob' }
const claude = {
  user: alice,
  channelId: 'channel',
  accountId: 'member-alice',
  provider: 'claude-code',
  runId: 'run-a',
} as const
const codex = {
  ...claude,
  user: bob,
  accountId: 'member-bob',
  provider: 'codex',
  runId: 'run-b',
} as const

function setup() {
  const links = new Map([
    [
      alice.userId,
      { account: { id: claude.accountId, email: 'alice@example.test' }, generation: 1 },
    ],
    [bob.userId, { account: { id: codex.accountId, email: 'bob@example.test' }, generation: 1 }],
  ])
  const membership = new Set([alice.userId, bob.userId])
  let unavailable = false
  const allowlist: Pick<AllowlistStore, 'isAllowed'> = {
    isAllowed: async (channel, user) => {
      if (unavailable) throw new Error('synthetic store diagnostic')
      return channel === 'channel' && membership.has(user)
    },
  }
  const identityLinks: Pick<IdentityLinkStore, 'findByChatUser' | 'findByAccount'> = {
    findByChatUser: async user => links.get(user.userId) ?? { generation: 0 },
    findByAccount: async (teamId, accountId) => {
      const match = [...links].filter(([, link]) => link.account.id === accountId)
      const userId = match.length === 1 ? match[0]?.[0] : undefined
      return userId ? { teamId, userId } : undefined
    },
  }
  let now = 100
  return {
    sessions: syntheticPersonalSubscriptions({ allowlist, identityLinks }, () => now),
    links,
    membership,
    setTime: (value: number) => (now = value),
    setUnavailable: (value: boolean) => (unavailable = value),
  }
}

const claudeSignIn = {
  accountId: claude.accountId,
  provider: claude.provider,
  runId: claude.runId,
  providerAccountId: 'synthetic-claude-alice',
  expiresAt: 120,
}
const codexSignIn = {
  accountId: codex.accountId,
  provider: codex.provider,
  runId: codex.runId,
  providerAccountId: 'synthetic-codex-bob',
  expiresAt: 120,
}

describe('offline personal subscription sign-in', () => {
  it('requires a current, unambiguous member link and channel access', async () => {
    const { sessions, links, membership } = setup()
    expect(await sessions.connect({ ...claude, accountId: codex.accountId }, claudeSignIn)).toBe(
      false,
    )
    const original = links.get(bob.userId)!
    links.set(bob.userId, links.get(alice.userId)!)
    expect(await sessions.connect(claude, claudeSignIn)).toBe(false)
    links.set(bob.userId, original)
    membership.delete(alice.userId)
    expect(await sessions.connect(claude, claudeSignIn)).toBe(false)
    links.delete(bob.userId)
    expect(await sessions.connect(codex, codexSignIn)).toBe(false)
  })

  it('refuses mismatched private sign-in evidence', async () => {
    const { sessions } = setup()
    expect(await sessions.connect(claude, { ...claudeSignIn, accountId: codex.accountId })).toBe(
      false,
    )
    expect(await sessions.connect(claude, { ...claudeSignIn, provider: codex.provider })).toBe(
      false,
    )
    expect(await sessions.take(claude)).toBe('sign-in-required')
  })

  it('keeps concurrent members, providers and runs separate', async () => {
    const { sessions } = setup()
    expect(
      await Promise.all([
        sessions.connect(claude, claudeSignIn),
        sessions.connect(codex, codexSignIn),
      ]),
    ).toEqual([true, true])
    expect(await sessions.take({ ...claude, provider: codex.provider })).toBe('sign-in-required')
    expect(await sessions.take({ ...codex, runId: claude.runId })).toBe('sign-in-required')
    expect(await sessions.take({ ...claude, user: { ...alice, teamId: 'other' } })).toBe(
      'sign-in-required',
    )
    expect(await Promise.all([sessions.take(claude), sessions.take(codex)])).toEqual([
      { status: 'synthetic', providerAccountId: claudeSignIn.providerAccountId },
      { status: 'synthetic', providerAccountId: codexSignIn.providerAccountId },
    ])
  })

  it('consumes each provider sign-in once and requires fresh evidence for the next run', async () => {
    const { sessions } = setup()
    expect(await sessions.connect(claude, claudeSignIn)).toBe(true)
    expect(await Promise.all([sessions.take(claude), sessions.take(claude)])).toEqual([
      { status: 'synthetic', providerAccountId: claudeSignIn.providerAccountId },
      'sign-in-required',
    ])
    expect(await sessions.connect(claude, { ...claudeSignIn })).toBe(false)
    expect(await sessions.take(claude)).toBe('sign-in-required')
    const next = { ...claude, runId: 'next-run' }
    expect(await sessions.connect(next, claudeSignIn)).toBe(false)
    const fresh = { ...claudeSignIn, runId: next.runId, providerAccountId: 'synthetic-new-account' }
    expect(await sessions.connect(next, fresh)).toBe(true)
    expect(await sessions.take(next)).toEqual({
      status: 'synthetic',
      providerAccountId: fresh.providerAccountId,
    })
  })

  it('refuses at expiry and after unlink/relink changes the generation', async () => {
    const { sessions, setTime, links } = setup()
    expect(await sessions.connect(claude, claudeSignIn)).toBe(true)
    setTime(claudeSignIn.expiresAt)
    expect(await sessions.take(claude)).toBe('sign-in-required')
    expect(await sessions.connect(claude, claudeSignIn)).toBe(false)

    expect(await sessions.connect(codex, { ...codexSignIn, expiresAt: 140 })).toBe(true)
    links.set(bob.userId, { ...links.get(bob.userId)!, generation: 2 })
    expect(await sessions.take(codex)).toBe('sign-in-required')
  })

  it('disconnects a pending use without affecting another member or provider', async () => {
    const { sessions } = setup()
    expect(await sessions.connect(claude, claudeSignIn)).toBe(true)
    expect(await sessions.connect(codex, codexSignIn)).toBe(true)
    const taking = sessions.take(claude)
    sessions.disconnect(claude)
    expect(await taking).toBe('sign-in-required')
    expect(await sessions.take(claude)).toBe('sign-in-required')
    expect(await sessions.take(codex)).toEqual({
      status: 'synthetic',
      providerAccountId: codexSignIn.providerAccountId,
    })
  })

  it('disconnects an in-flight connection and permits a fresh sign-in', async () => {
    const { sessions } = setup()
    const connecting = sessions.connect(claude, claudeSignIn)
    sessions.disconnect(claude)
    sessions.disconnect(claude)
    expect(await connecting).toBe(false)
    expect(await sessions.take(claude)).toBe('sign-in-required')

    const fresh = { ...claudeSignIn, providerAccountId: 'synthetic-reconnected' }
    expect(await sessions.connect(claude, fresh)).toBe(true)
    expect(await sessions.take(claude)).toEqual({
      status: 'synthetic',
      providerAccountId: fresh.providerAccountId,
    })
  })

  it('returns a generic refusal and invalidates pending use after an eligibility outage', async () => {
    const { sessions, setUnavailable } = setup()
    expect(await sessions.connect(claude, claudeSignIn)).toBe(true)
    setUnavailable(true)
    expect(await sessions.take(claude)).toBe('sign-in-required')
    expect(await sessions.connect(codex, codexSignIn)).toBe(false)
    setUnavailable(false)
    expect(await sessions.take(claude)).toBe('sign-in-required')
  })
})
