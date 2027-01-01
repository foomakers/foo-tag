import { expect, it } from 'vitest'
import {
  admitPersonalRequest,
  decodePersonalRequest,
  dispatchPersonal,
  parsePersonalCommand,
  scopeOf,
  type PersonalRequest,
  type PersonalIngressDeps,
} from './personal-request.js'
import { MemoryPersonalRevocations } from './personal-revocations.js'
const event = {
  teamId: 'team',
  channelId: 'channel',
  eventId: 'ev1',
  userId: 'alice',
  text: 'personal codex hello',
  ts: '1',
  addressed: true,
}
function fixture() {
  const requests: PersonalRequest[] = []
  let generation = 7,
    allowed = true,
    approved = true
  const revocations = new MemoryPersonalRevocations()
  const deps: PersonalIngressDeps = {
    stores: {
      allowlist: { isAllowed: async () => allowed },
      identityLinks: {
        findByChatUser: async ({ userId }) => ({
          generation,
          account: { id: 'account-' + userId, email: '' },
        }),
        findByAccount: async (teamId, id) => ({ teamId, userId: id.slice(8) }),
      },
    },
    repositories: async () => ({ allowed: ['org/repo'], defaultRepo: 'org/repo' }),
    revocations,
    approved: async () => approved,
    enqueue: async request => {
      requests.push(request)
      return true
    },
    now: () => 1000,
  }
  return {
    requests,
    deps,
    revokeLink: () => {
      generation++
    },
    deny: () => {
      allowed = false
    },
    disable: () => {
      approved = false
    },
  }
}
it('strictly distinguishes explicit provider commands and rejects unsupported or malformed personal commands', () => {
  expect(parsePersonalCommand('hello')).toBeUndefined()
  expect(parsePersonalCommand('personal codex hello world')).toEqual({
    type: 'run',
    provider: 'codex',
    prompt: 'hello world',
  })
  expect(parsePersonalCommand('personal revoke claude-code')).toEqual({
    type: 'revoke',
    provider: 'claude-code',
  })
  for (const t of [
    'personal',
    'personal api-key hi',
    'personal codex',
    'personal revoke codex extra',
  ])
    expect(parsePersonalCommand(t)).toEqual({ type: 'invalid' })
})
it('queues only verified members, binds the current link generation and epoch, and revalidates on the runner', async () => {
  const f = fixture(),
    command = { type: 'run', provider: 'codex', prompt: 'hello' } as const
  expect(await dispatchPersonal(f.deps, event, command)).toBe('queued')
  const req = f.requests[0]!
  expect(req.personal).toMatchObject({
    channelId: 'channel',
    userId: 'alice',
    accountId: 'account-alice',
    generation: 7,
    grantEpoch: 'initial',
    threadEpoch: 'initial',
    repo: 'org/repo',
    provider: 'codex',
    until: 301000,
  })
  expect(decodePersonalRequest(JSON.parse(JSON.stringify(req)))).toEqual(req)
  expect(() =>
    decodePersonalRequest({ ...req, personal: { ...req.personal, accessToken: 'synthetic' } }),
  ).toThrow()
  const admission = { ...f.deps, approved: async () => true }
  expect(await admitPersonalRequest(admission, req)).toBe(true)
  await f.deps.revocations.revoke({ ...scopeOf(req), provider: 'claude-code' })
  expect(await admitPersonalRequest(admission, req)).toBe(true)
  await dispatchPersonal(f.deps, event, { type: 'revoke', provider: 'codex' })
  expect(await admitPersonalRequest(admission, req)).toBe(false)
  expect(await dispatchPersonal(f.deps, { ...event, eventId: 'new' }, command)).toBe('queued')
  expect(await admitPersonalRequest(admission, f.requests[1]!)).toBe(true)
  f.revokeLink()
  expect(await admitPersonalRequest(admission, f.requests[1]!)).toBe(false)
})
it('refuses unapproved or unauthorized work before enqueue, and never invokes a fallback', async () => {
  const f = fixture(),
    command = { type: 'run', provider: 'claude-code', prompt: 'test' } as const
  f.disable()
  expect(await dispatchPersonal(f.deps, event, command)).toBe('unavailable')
  f.deny()
  expect(await dispatchPersonal(f.deps, event, command)).toBe('unauthorized')
  expect(f.requests).toEqual([])
})

it('durable thread stop invalidates queued turns before runner receipt but not later or unrelated turns', async () => {
  const f = fixture()
  const command = { type: 'run', provider: 'codex', prompt: 'hello' } as const
  await dispatchPersonal(f.deps, { ...event, threadTs: 'thread' }, command)
  await dispatchPersonal(f.deps, { ...event, eventId: 'other', threadTs: 'other' }, command)
  const admission = { ...f.deps, approved: async () => true }
  const thread = { teamId: event.teamId, channelId: event.channelId, threadTs: 'thread' }
  await f.deps.revocations.stopThread(thread)
  expect(await admitPersonalRequest(admission, f.requests[0]!)).toBe(false)
  expect(await admitPersonalRequest(admission, f.requests[1]!)).toBe(true)
  await dispatchPersonal(
    f.deps,
    { ...event, eventId: 'new', threadTs: 'thread', userId: 'bob' },
    command,
  )
  expect(await admitPersonalRequest(admission, f.requests[2]!)).toBe(true)
})

it('passes verified channel coordinates to the provider policy', async () => {
  const f = fixture()
  f.deps.approved = async (provider, teamId, channelId) =>
    provider === 'codex' && teamId === 'team' && channelId === 'channel'
  const command = { type: 'run', provider: 'codex', prompt: 'hello' } as const
  expect(await dispatchPersonal(f.deps, { ...event, channelId: 'other' }, command)).toBe(
    'unavailable',
  )
  expect(await dispatchPersonal(f.deps, event, command)).toBe('queued')
})
