import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  DockerLifecycle,
  DockerPiSandboxProvider,
  type SandboxSnapshot,
  type StartJobRequest,
} from '@learnn/execution'
import { FakeDockerRuntime, fakeProviderProxies } from '@learnn/execution/test-utils'
import type { AllowlistStore, IdentityLinkStore } from '@learnn/shared'
import { describe, expect, it, onTestFinished } from 'vitest'
import { startSandboxRun } from '../sandbox-run.js'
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
  signInGeneration: 0,
  providerAccountId: 'synthetic-claude-alice',
  expiresAt: 120,
}
const codexSignIn = {
  accountId: codex.accountId,
  provider: codex.provider,
  runId: codex.runId,
  signInGeneration: 0,
  providerAccountId: 'synthetic-codex-bob',
  expiresAt: 120,
}

function sandboxContract(sessions: ReturnType<typeof syntheticPersonalSubscriptions>) {
  const runtime = new FakeDockerRuntime()
  const proxies = fakeProviderProxies()
  const { modelProxy } = proxies
  const modelLeases: Parameters<typeof modelProxy.open>[] = []
  const startedJobs: StartJobRequest[] = []
  class RecordingProvider extends DockerPiSandboxProvider {
    override startJob(request: StartJobRequest) {
      startedJobs.push(request)
      return super.startJob(request)
    }
  }
  const provider = new RecordingProvider({
    ...proxies,
    modelProxy: {
      open(...args) {
        modelLeases.push(args)
        return modelProxy.open(...args)
      },
    },
    lifecycle: new DockerLifecycle(runtime),
    image: 'learnn/pi:1.4.0',
    resolveMount: async () => ({ commit: 'fixture', skills: [] }),
    prepareWorkspace: repo => mkdtemp(join(tmpdir(), `${repo.split('/')[1]}-`)),
    stopTimeoutMs: 1,
  })
  onTestFinished(async () => {
    await Promise.all(runtime.running.map(id => provider.stop(id)))
  })

  // The test substitutes offline pi routes for the personal providers at the Session seam.
  const snapshots = new Map<string, SandboxSnapshot>([
    [claudeSignIn.providerAccountId, fixtureSnapshot('anthropic', 'synthetic-claude')],
    [codexSignIn.providerAccountId, fixtureSnapshot('openai', 'synthetic-codex')],
  ])
  type Scope = Parameters<typeof sessions.take>[0]
  async function start(scope: Scope) {
    const { channelId, runId, user } = scope
    const thread = { channelId, threadTs: runId, teamId: user.teamId }
    const request = {
      channelId,
      repo: `fixture/${user.userId}`,
      prompt: `hold ${runId}`,
      requester: { ...thread, userId: user.userId },
    }
    return startSandboxRun(provider, request, {
      ...thread,
      async open(request, startJob) {
        const signIn = await sessions.take(scope)
        if (signIn === 'sign-in-required') throw new Error(signIn)
        const snapshot = snapshots.get(signIn.providerAccountId)
        if (!snapshot) throw new Error('sign-in-required')
        return startJob({ ...request, snapshot })
      },
    })
  }
  return { runtime, start, startedJobs, modelLeases }
}

function fixtureSnapshot(provider: SandboxSnapshot['provider'], model: string): SandboxSnapshot {
  return { environmentId: 'offline', agent: 'pi', setupScript: '', variables: [], provider, model }
}

it('admits two scoped Session starts into Docker and refuses without a fallback', async () => {
  const { sessions } = setup()
  const { runtime, start, startedJobs, modelLeases } = sandboxContract(sessions)
  expect(await sessions.connect(claude, claudeSignIn)).toBe(true)
  expect(await sessions.connect(codex, codexSignIn)).toBe(true)

  const refused = { error: new Error('sign-in-required') }
  expect(await start({ ...claude, provider: codex.provider })).toEqual(refused)
  expect(startedJobs).toEqual([])

  const [first, second] = await Promise.all([start(claude), start(codex)])
  if ('error' in first) throw first.error
  if ('error' in second) throw second.error
  expect(first.status).toBe('started')
  expect(second.status).toBe('started')
  expect(new Set(runtime.running)).toEqual(new Set([first.jobId, second.jobId]))
  expect(runtime.running).toHaveLength(2)
  expect(startedJobs).toContainEqual(
    expect.objectContaining({
      thread: 'workspace/channel/run-a',
      requester: expect.objectContaining({ userId: 'alice' }),
      snapshot: expect.objectContaining({ provider: 'anthropic', model: 'synthetic-claude' }),
    }),
  )
  expect(startedJobs).toContainEqual(
    expect.objectContaining({
      thread: 'workspace/channel/run-b',
      requester: expect.objectContaining({ userId: 'bob' }),
      snapshot: expect.objectContaining({ provider: 'openai', model: 'synthetic-codex' }),
    }),
  )
  const workspaceMount = (jobId: string) =>
    runtime.created
      .find(box => box.id === jobId)
      ?.args.filter(arg => arg.includes(',dst=/workspace,'))
  expect(workspaceMount(first.jobId)).toEqual([expect.stringContaining('/alice-')])
  expect(workspaceMount(second.jobId)).toEqual([expect.stringContaining('/bob-')])

  const revoked = { ...claude, runId: 'revoked' }
  expect(await sessions.connect(revoked, { ...claudeSignIn, runId: revoked.runId })).toBe(true)
  sessions.disconnect(revoked)
  expect(await start(revoked)).toEqual(refused)
  expect(startedJobs).toHaveLength(2)
  expect(modelLeases).toHaveLength(2)
  expect(runtime.created).toHaveLength(2)
})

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

  it('keeps the other provider connected for the same member and run on disconnect', async () => {
    const { sessions } = setup()
    const otherProvider = { ...claude, provider: 'codex' } as const
    const otherSignIn = {
      ...codexSignIn,
      accountId: claude.accountId,
      runId: claude.runId,
      providerAccountId: 'synthetic-codex-alice',
    }
    expect(
      await Promise.all([
        sessions.connect(claude, claudeSignIn),
        sessions.connect(otherProvider, otherSignIn),
      ]),
    ).toEqual([true, true])
    sessions.disconnect(claude)
    expect(await sessions.take(claude)).toBe('sign-in-required')
    expect(await sessions.take(otherProvider)).toEqual({
      status: 'synthetic',
      providerAccountId: otherSignIn.providerAccountId,
    })
  })

  it('disconnects an in-flight connection and permits a fresh sign-in', async () => {
    const { sessions } = setup()
    const connecting = sessions.connect(claude, claudeSignIn)
    sessions.disconnect(claude)
    sessions.disconnect(claude)
    expect(await connecting).toBe(false)
    expect(await sessions.take(claude)).toBe('sign-in-required')

    const fresh = {
      ...claudeSignIn,
      signInGeneration: 2,
      providerAccountId: 'synthetic-reconnected',
    }
    expect(await sessions.connect(claude, fresh)).toBe(true)
    expect(await sessions.take(claude)).toEqual({
      status: 'synthetic',
      providerAccountId: fresh.providerAccountId,
    })
  })

  it('refuses evidence issued before disconnect and admits a fresh sign-in', async () => {
    const { sessions } = setup()
    expect(await sessions.connect(claude, claudeSignIn)).toBe(true)
    sessions.disconnect(claude)
    expect(await sessions.connect(claude, { ...claudeSignIn })).toBe(false)
    expect(await sessions.take(claude)).toBe('sign-in-required')
    expect(await sessions.connect(codex, codexSignIn)).toBe(true)

    const fresh = {
      ...claudeSignIn,
      signInGeneration: 1,
      providerAccountId: 'synthetic-reconnected',
    }
    const reconnecting = sessions.connect(claude, fresh)
    expect(await sessions.connect(claude, claudeSignIn)).toBe(false)
    expect(await reconnecting).toBe(true)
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
