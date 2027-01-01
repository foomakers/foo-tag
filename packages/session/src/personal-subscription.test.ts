import { composePersonalSubscriptions } from './personal-provider-composition.js'
import type { AllowlistStore, IdentityLinkStore } from '@learnn/shared'
import { expect, it } from 'vitest'
import {
  PersonalSubscriptionSessions,
  type PersonalSubscriptionDriver,
} from './personal-subscription.js'

const alice = {
  user: { teamId: 'team', userId: 'alice' },
  channelId: 'channel',
  accountId: 'member-alice',
  provider: 'codex',
  runId: 'run-1',
} as const
const bob = { ...alice, user: { teamId: 'team', userId: 'bob' }, accountId: 'member-bob' } as const
const claude = { ...alice, provider: 'claude-code' } as const

function fixture() {
  let generation = 1
  let allowed = true
  let ambiguous = false
  let now = 100
  const member = (user: string) => 'member-' + user
  const stores = {
    allowlist: { isAllowed: async () => allowed } satisfies Pick<AllowlistStore, 'isAllowed'>,
    identityLinks: {
      findByChatUser: async ({ userId }) => ({
        account: { id: member(userId), email: userId + '@example.test' },
        generation,
      }),
      findByAccount: async (teamId, id) =>
        ambiguous ? undefined : { teamId, userId: id.slice(7) },
    } satisfies Pick<IdentityLinkStore, 'findByChatUser' | 'findByAccount'>,
  }
  return {
    stores,
    now: () => now,
    advance: () => {
      now += 100_000
    },
    relink: () => {
      generation++
    },
    deny: () => {
      allowed = false
    },
    makeAmbiguous: () => {
      ambiguous = true
    },
  }
}

function fakeDriver() {
  const calls = { signIn: 0, run: [] as string[], stop: 0 }
  const behavior: {
    stop: () => Promise<boolean>
    run: (prompt: string, signal: AbortSignal) => Promise<boolean>
    signIn: () => ReturnType<PersonalSubscriptionDriver['signIn']>
  } = {
    stop: async () => true,
    run: async (_prompt: string, _signal: AbortSignal) => true,
    signIn: async () => ({ expiresAt: 90_000, run, disconnect: stop }),
  }
  const stop = async () => {
    calls.stop++
    return behavior.stop()
  }
  const run = async (prompt: string, signal: AbortSignal) => {
    calls.run.push(prompt)
    return behavior.run(prompt, signal)
  }
  const signIn: PersonalSubscriptionDriver['signIn'] = async () => {
    calls.signIn++
    return behavior.signIn()
  }
  return { signIn, run, stop, calls, behavior }
}

it('defaults to unavailable and refuses missing, ambiguous or mismatched members', async () => {
  const { stores, now, makeAmbiguous } = fixture()
  const codex = fakeDriver()
  const disabled = new PersonalSubscriptionSessions(stores, {}, now)
  await expect(disabled.connect(alice)).resolves.toBe('unavailable')
  await expect(disabled.run(alice, 'offline')).resolves.toBe('sign-in-required')
  const sessions = new PersonalSubscriptionSessions(stores, { codex }, now)
  await expect(sessions.connect({ ...alice, accountId: bob.accountId })).resolves.toBe(
    'sign-in-required',
  )
  makeAmbiguous()
  await expect(sessions.connect(alice)).resolves.toBe('sign-in-required')
  expect(codex.calls.signIn).toBe(0)
})

it('keeps providers, members and runs distinct and spends each grant once', async () => {
  const { stores, now } = fixture()
  const codex = fakeDriver()
  const native = fakeDriver()
  const sessions = new PersonalSubscriptionSessions(stores, { codex, 'claude-code': native }, now)
  await expect(Promise.all([sessions.connect(alice), sessions.connect(claude)])).resolves.toEqual([
    'connected',
    'connected',
  ])
  await expect(sessions.run(bob, 'offline')).resolves.toBe('sign-in-required')
  await expect(sessions.run({ ...alice, runId: 'other' }, 'offline')).resolves.toBe(
    'sign-in-required',
  )
  await expect(
    Promise.all([sessions.run(alice, 'first'), sessions.run(alice, 'second')]),
  ).resolves.toEqual(['completed', 'sign-in-required'])
  await expect(sessions.run(claude, 'claude')).resolves.toBe('completed')
  expect(codex.calls.run).toEqual(['first'])
  expect(native.calls.run).toEqual(['claude'])
  expect(codex.calls.stop).toBe(1)
  expect(native.calls.stop).toBe(1)
})

it.each(['advance', 'relink', 'deny'] as const)(
  'refuses and disconnects an invalid grant (%s)',
  async invalidate => {
    const identity = fixture()
    const codex = fakeDriver()
    const sessions = new PersonalSubscriptionSessions(identity.stores, { codex }, identity.now)
    await expect(sessions.connect(alice)).resolves.toBe('connected')
    identity[invalidate]()
    await expect(sessions.run(alice, 'offline')).resolves.toBe('sign-in-required')
    expect(codex.calls.run).toEqual([])
    expect(codex.calls.stop).toBe(1)
  },
)

it('discards a private login that finishes after disconnect', async () => {
  const { stores, now } = fixture()
  const codex = fakeDriver()
  const registered = Promise.withResolvers<void>()
  const credential =
    Promise.withResolvers<Awaited<ReturnType<PersonalSubscriptionDriver['signIn']>>>()
  codex.behavior.signIn = async () => {
    registered.resolve()
    return credential.promise
  }
  const sessions = new PersonalSubscriptionSessions(stores, { codex }, now)
  const binding = sessions.connect(alice)
  await registered.promise
  const disconnected = sessions.disconnect(alice)
  await expect(sessions.run(alice, 'offline')).resolves.toBe('sign-in-required')
  credential.resolve({ expiresAt: 90_000, run: codex.run, disconnect: codex.stop })
  await expect(binding).resolves.toBe('sign-in-required')
  await expect(disconnected).resolves.toBe('disconnected')
  expect(codex.calls.stop).toBe(1)
})

it('aborts an in-flight run on disconnect and suppresses late success', async () => {
  const { stores, now } = fixture()
  const codex = fakeDriver()
  const launched = Promise.withResolvers<AbortSignal>()
  const result = Promise.withResolvers<boolean>()
  codex.behavior.run = async (_prompt, signal) => {
    launched.resolve(signal)
    return result.promise
  }
  const sessions = new PersonalSubscriptionSessions(stores, { codex }, now)
  await sessions.connect(alice)
  const run = sessions.run(alice, 'offline')
  const signal = await launched.promise
  await expect(sessions.disconnect(alice)).resolves.toBe('disconnected')
  expect(signal.aborted).toBe(true)
  result.resolve(true)
  await expect(run).resolves.toBe('unavailable')
  expect(codex.calls.stop).toBe(1)
})

it('reports unconfirmed cleanup and refuses to reopen that slot', async () => {
  const { stores, now } = fixture()
  const codex = fakeDriver()
  codex.behavior.stop = async () => {
    throw new Error('private provider diagnostics')
  }
  const sessions = new PersonalSubscriptionSessions(stores, { codex }, now)
  await sessions.connect(alice)
  await expect(sessions.run(alice, 'offline')).resolves.toBe('cleanup-unconfirmed')
  await expect(sessions.connect(alice)).resolves.toBe('unavailable')
  expect(codex.calls.signIn).toBe(1)
})

it('refuses a completed result if the member loses their identity while the run is active', async () => {
  const identity = fixture()
  const codex = fakeDriver()
  const launched = Promise.withResolvers<void>()
  const result = Promise.withResolvers<boolean>()
  codex.behavior.run = async () => {
    launched.resolve()
    return result.promise
  }
  const sessions = new PersonalSubscriptionSessions(identity.stores, { codex }, identity.now)
  await sessions.connect(alice)
  const run = sessions.run(alice, 'offline')
  await launched.promise
  identity.relink()
  result.resolve(true)
  await expect(run).resolves.toBe('unavailable')
  expect(codex.calls.stop).toBe(1)
})

it('revokes every run of the selected member and provider without touching other grants', async () => {
  const { stores, now } = fixture()
  const codex = fakeDriver()
  const native = fakeDriver()
  const sessions = new PersonalSubscriptionSessions(stores, { codex, 'claude-code': native }, now)
  const second = { ...alice, channelId: 'other-channel', runId: 'run-2' }
  for (const request of [alice, second, bob, claude]) {
    await expect(sessions.connect(request)).resolves.toBe('connected')
  }
  const cleaned = Promise.withResolvers<boolean>()
  codex.behavior.stop = () => cleaned.promise
  const revocation = sessions.revokeProvider(alice)
  await expect(sessions.connect({ ...alice, runId: 'run-3' })).resolves.toBe('unavailable')
  await expect(sessions.run(alice, 'offline')).resolves.toBe('sign-in-required')
  await expect(sessions.run(second, 'offline')).resolves.toBe('sign-in-required')
  cleaned.resolve(true)
  await expect(revocation).resolves.toBe('disconnected')
  expect(codex.calls.stop).toBe(2)
  expect(native.calls.stop).toBe(0)
  await expect(sessions.run(claude, 'offline')).resolves.toBe('completed')
  await expect(sessions.run(bob, 'offline')).resolves.toBe('completed')
  await expect(sessions.connect({ ...alice, runId: 'run-3' })).resolves.toBe('connected')
  await sessions.disconnect({ ...alice, runId: 'run-3' })
})

it('keeps the member/provider quarantined when revocation cannot confirm cleanup', async () => {
  const { stores, now } = fixture()
  const codex = fakeDriver()
  const other = fakeDriver()
  const sessions = new PersonalSubscriptionSessions(stores, { codex, 'claude-code': other }, now)
  await sessions.connect(alice)
  codex.behavior.stop = async () => false
  await expect(sessions.revokeProvider(alice)).resolves.toBe('cleanup-unconfirmed')
  await expect(sessions.connect({ ...alice, runId: 'new' })).resolves.toBe('unavailable')
  await expect(sessions.connect(claude)).resolves.toBe('connected')
  await expect(sessions.connect(bob)).resolves.toBe('connected')
  await sessions.disconnect(claude)
  await sessions.disconnect(bob)
})

it('quarantines every run of a member/provider after an ordinary disconnect cannot confirm custody', async () => {
  const { stores, now } = fixture()
  const codex = fakeDriver()
  const native = fakeDriver()
  const sessions = new PersonalSubscriptionSessions(stores, { codex, 'claude-code': native }, now)
  const sibling = { ...alice, runId: 'sibling' }
  await sessions.connect(alice)
  await sessions.connect(sibling)
  codex.behavior.stop = async () => false
  await expect(sessions.disconnect(alice)).resolves.toBe('cleanup-unconfirmed')
  await expect(sessions.connect({ ...alice, runId: 'fresh' })).resolves.toBe('unavailable')
  await expect(sessions.run(sibling, 'offline')).resolves.toBe('sign-in-required')
  expect(codex.calls.run).toEqual([])
  await expect(sessions.connect(claude)).resolves.toBe('connected')
  await expect(sessions.connect(bob)).resolves.toBe('connected')
})

it('production composition without an approved deployment cannot sign in or run either personal provider', async () => {
  const { stores } = fixture()
  const sessions = composePersonalSubscriptions(stores)
  await expect(sessions.connect(alice)).resolves.toBe('unavailable')
  await expect(sessions.connect(claude)).resolves.toBe('unavailable')
  await expect(sessions.run(alice, 'no fallback')).resolves.toBe('sign-in-required')
  await expect(sessions.run(claude, 'no fallback')).resolves.toBe('sign-in-required')
})

it.each([true, false])(
  'releases final answer only after confirmed cleanup: %s',
  async confirmed => {
    const { stores, now } = fixture()
    const codex = fakeDriver()
    const output: string[] = []
    const cleanup = Promise.withResolvers<boolean>()
    const began = Promise.withResolvers<void>()
    codex.behavior.signIn = async () => ({
      expiresAt: 90_000,
      run: async (_prompt, _signal, answer) => {
        answer?.('final output')
        return true
      },
      disconnect: async () => {
        began.resolve()
        return cleanup.promise
      },
    })
    const sessions = new PersonalSubscriptionSessions(stores, { codex }, now)
    await sessions.connect(alice)
    const run = sessions.run(alice, 'offline', text => output.push(text))
    await began.promise
    expect(output).toEqual([])
    cleanup.resolve(confirmed)
    await expect(run).resolves.toBe(confirmed ? 'completed' : 'cleanup-unconfirmed')
    expect(output).toEqual(confirmed ? ['final output'] : [])
  },
)
