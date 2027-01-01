import { mkdtemp, mkdir, realpath, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { PersonalSubscriptionSessions, type PersonalSubscriptionDriver } from '@learnn/session'
import { SharedPersonalRunner } from './personal-execute.js'
import { FilePersonalChannelJournal } from './personal-channel-journal.js'
import { MemoryPersonalRevocations } from './personal-revocations.js'
import { admitPersonalRequest, scopeOf, type PersonalRequest } from './personal-request.js'
const request = (
  id: string,
  userId: string,
  provider: 'claude-code' | 'codex',
  prompt: string,
): PersonalRequest => ({
  id,
  teamId: 't',
  threadTs: id,
  personal: {
    channelId: 'c',
    userId,
    accountId: 'acct-' + userId,
    generation: 1,
    grantEpoch: 'initial',
    threadEpoch: 'initial',
    provider,
    repo: 'org/repo',
    prompt,
    until: Date.now() + 60_000,
  },
})
it('serializes simultaneous member turns, shares history across providers, and revokes only the owner without discarding conversation', async () => {
  const root = await realpath(await mkdtemp('/tmp/ft-exec-')),
    state = join(root, 'state'),
    workspace = join(root, 'repo')
  await mkdir(state, { mode: 0o700 })
  await mkdir(workspace, { mode: 0o700 })
  try {
    const stores = {
      allowlist: { isAllowed: async () => true },
      identityLinks: {
        findByChatUser: async ({ userId }: { userId: string }) => ({
          generation: 1,
          account: { id: 'acct-' + userId, email: '' },
        }),
        findByAccount: async (teamId: string, id: string) => ({ teamId, userId: id.slice(5) }),
      },
    }
    const revocations = new MemoryPersonalRevocations(),
      calls: string[] = [],
      started = Promise.withResolvers<void>(),
      go = Promise.withResolvers<void>(),
      pending = Promise.withResolvers<void>()
    const driver: PersonalSubscriptionDriver = {
      signIn: async scope => ({
        expiresAt: Date.now() + 60_000,
        run: async (text, signal, answer) => {
          calls.push(scope.user.userId + ':' + text)
          if (scope.runId === 'a1') {
            started.resolve()
            await go.promise
            answer?.('answer-A')
            return true
          }
          if (scope.runId === 'a2') {
            pending.resolve()
            await new Promise<void>(resolve =>
              signal.addEventListener('abort', () => resolve(), { once: true }),
            )
            return false
          }
          answer?.('answer-B')
          return true
        },
        disconnect: async () => true,
      }),
    }
    const sessions = new PersonalSubscriptionSessions(stores, {
      'claude-code': driver,
      codex: driver,
    })
    const admission = {
      stores,
      revocations,
      repositories: async () => ({ allowed: ['org/repo'], defaultRepo: 'org/repo' }),
      approved: async () => true,
    }
    const runner = new SharedPersonalRunner({
      sessions,
      journal: new FilePersonalChannelJournal(state),
      workspace: async () => workspace,
      admit: r => admitPersonalRequest(admission, r),
      pollMs: 5,
    })
    const a = runner.execute(request('a1', 'alice', 'claude-code', 'first'))
    await started.promise
    const b = runner.execute(request('b1', 'bob', 'codex', 'second'))
    expect(calls).toEqual(['alice:first'])
    go.resolve()
    expect(await a).toBe('answer-A')
    expect(await b).toBe('answer-B')
    expect(calls[1]).toContain('answer-A')
    const req = request('a2', 'alice', 'claude-code', 'pending'),
      active = runner.execute(req)
    await pending.promise
    const next = runner.execute(request('b2', 'bob', 'codex', 'continue'))
    await revocations.revoke(scopeOf(req))
    expect(await active).toContain('unavailable')
    expect(await next).toBe('answer-B')
    expect(calls.at(-1)).toContain('answer-A')
    expect(calls.at(-1)).toContain('answer-B')
    expect(calls.at(-1)).toContain('interrupted or failed')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

it('refuses a pending channel lease when the broker shuts down before admission', async () => {
  const entering = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  const finished: boolean[] = []
  let signIns = 0
  const sessions = new PersonalSubscriptionSessions(
    {
      allowlist: { isAllowed: async () => true },
      identityLinks: {
        findByChatUser: async () => ({ generation: 1, account: { id: 'acct-alice', email: '' } }),
        findByAccount: async teamId => ({ teamId, userId: 'alice' }),
      },
    },
    {
      codex: {
        signIn: async () => {
          signIns++
          return undefined
        },
      },
    },
  )
  const runner = new SharedPersonalRunner({
    sessions,
    workspace: async () => '/fixture',
    admit: async () => true,
    journal: {
      acquire: async () => {
        entering.resolve()
        await release.promise
        return {
          history: [],
          finish: async confirmed => {
            finished.push(confirmed)
          },
        }
      },
    },
  })
  const run = runner.execute(request('a', 'alice', 'codex', 'pending'))
  await entering.promise
  await runner.shutdown()
  release.resolve()
  expect(await run).toContain('unavailable')
  expect(signIns).toBe(0)
  expect(finished).toEqual([true])
})

it('stops the exact pending reservation before journal admission and never signs in', async () => {
  const preparing = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  let signIns = 0
  const sessions = new PersonalSubscriptionSessions(
    {
      allowlist: { isAllowed: async () => true },
      identityLinks: {
        findByChatUser: async () => ({ generation: 1, account: { id: 'acct-alice', email: '' } }),
        findByAccount: async teamId => ({ teamId, userId: 'alice' }),
      },
    },
    {
      codex: {
        signIn: async () => {
          signIns++
          return undefined
        },
      },
    },
  )
  const runner = new SharedPersonalRunner({
    sessions,
    workspace: async () => {
      preparing.resolve()
      await release.promise
      return '/fixture'
    },
    admit: async () => true,
    journal: { acquire: async () => ({ history: [], finish: async () => {} }) },
  })
  const req = request('a', 'alice', 'codex', 'pending')
  const run = runner.execute(req)
  await preparing.promise
  await runner.stop({
    teamId: req.teamId,
    channelId: req.personal.channelId,
    threadTs: req.threadTs,
  })
  release.resolve()
  expect(await run).toContain('unavailable')
  expect(signIns).toBe(0)
})
