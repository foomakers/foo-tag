import { openSqliteStorage } from '@learnn/storage-sqlite'
import { describe, expect, it } from 'vitest'
import { authorize } from './authorize.js'
import {
  changeChannelAccess,
  channelAccess,
  type ChannelAccessDeps,
} from './change-channel-access.js'

const ada = { id: 'g-1', email: 'ada@example.com', name: 'Ada' }
const bob = { id: 'g-2', email: 'bob@example.com', name: 'Bob' }
const eve = { id: 'g-3', email: 'eve@example.com', name: 'Eve' }
const RELEASE = '-1001'

/** Ada is org admin; Bob is channel admin of C1; Eve is a member. Both are linked. */
async function setup() {
  const { collaboration: roles, config } = openSqliteStorage().ports
  for (const user of [ada, bob, eve]) await roles.consoleIdentity.recordUser(user)
  await roles.orgRoles.seedOrgAdmins([ada.email])
  await roles.orgRoles.claimSeed(ada)
  const link = (userId: string, account: typeof bob) =>
    roles.identityLinks.link({ user: { teamId: 'T1', userId }, generation: 0, account })
  await link('U2', bob)
  await link('U3', eve)
  await roles.allowlist.add('C1', 'U2', 'admin')
  for (const channelId of ['C1', 'C2', RELEASE])
    await config.putBinding({ channelId, allowlist: [], admins: [] })
  const logs: unknown[] = []
  const deps: ChannelAccessDeps = {
    roles,
    bindings: config,
    logger: { info: (entry, message) => void logs.push([entry, message]) },
  }
  const answered = (userId: string, channelId = 'C1') =>
    authorize(roles.allowlist, channelId, userId)
  return { deps, roles, logs, answered }
}

const add = { channelId: 'C1', userId: 'U9', action: 'add' }

describe('change who may use the bot in a channel (AC2, AC3)', () => {
  it.each([
    ['an org admin', ada],
    ['the channel admin', bob],
  ])('%s adds and removes a user, from the next message', async (_, who) => {
    const { deps, logs, answered } = await setup()
    expect(await answered('U9')).toBe(false)
    expect(await changeChannelAccess(deps, who.id, add)).toBe('applied')
    expect(await answered('U9')).toBe(true)
    expect(await answered('U9', 'C2')).toBe(false)
    expect(await changeChannelAccess(deps, who.id, { ...add, action: 'remove' })).toBe('applied')
    expect(await answered('U9')).toBe(false)
    const entry = { actor: who.id, channel: 'C1', target: 'U9' }
    expect(logs).toEqual([
      [{ ...entry, action: 'add' }, 'channel access changed'],
      [{ ...entry, action: 'remove' }, 'channel access changed'],
    ])
  })

  it('refuses a member and the admin of another channel', async () => {
    const { deps, logs, answered } = await setup()
    expect(await changeChannelAccess(deps, eve.id, add)).toBe('admin-required')
    expect(await changeChannelAccess(deps, bob.id, { ...add, channelId: 'C2' })).toBe(
      'admin-required',
    )
    expect([logs, await answered('U9'), await answered('U9', 'C2')]).toEqual([[], false, false])
  })

  it('refuses a channel admin whose role is gone', async () => {
    const { deps, roles, answered } = await setup()
    await roles.allowlist.remove('C1', 'U2', 'admin')
    expect(await changeChannelAccess(deps, bob.id, add)).toBe('admin-required')
    expect(await answered('U9')).toBe(false)
  })

  it('an admin off the allowlist stays allowed', async () => {
    const { deps, answered } = await setup()
    const own = { channelId: 'C1', userId: 'U2', action: 'remove' }
    expect(await changeChannelAccess(deps, ada.id, own)).toBe('applied')
    expect(await answered('U2')).toBe(true)
  })

  it.each([
    ['C1', '42', 'invalid-user'],
    ['C1', 'bob', 'invalid-user'],
    ['C1', undefined, 'invalid-user'],
    [RELEASE, 'U9', 'invalid-user'],
    [RELEASE, '42', 'applied'],
    ['C9', 'U9', 'unknown'],
    [undefined, 'U9', 'unknown'],
  ])('checks channel %s and user %s: %s', async (channelId, userId, outcome) => {
    const { deps } = await setup()
    const change = { channelId, userId, action: 'add' }
    expect(await changeChannelAccess(deps, ada.id, change)).toBe(outcome)
  })

  it.each([undefined, 'x', { ...add, action: 'admin' }])('refuses the body %o', async body => {
    const { deps, logs } = await setup()
    expect(await changeChannelAccess(deps, ada.id, body)).toMatch(/unknown|invalid-change/)
    expect(logs).toEqual([])
  })
})

describe('who has access to a channel (AC1)', () => {
  it('tells admins from allowed users and names the linked ones on that client', async () => {
    const { deps, roles } = await setup()
    await roles.allowlist.add('C1', 'U3', 'allowlist')
    await roles.allowlist.add('C1', 'U9', 'allowlist')
    const access = await channelAccess(roles, ['C1', 'C2'])
    expect(access.get('C1')).toEqual({
      admins: [{ id: 'U2', name: 'Bob' }],
      allowlist: [{ id: 'U3', name: 'Eve' }, { id: 'U9' }],
    })
    expect(access.get('C2')).toEqual({ admins: [], allowlist: [] })
    await changeChannelAccess(deps, ada.id, { channelId: 'C1', userId: 'U3', action: 'remove' })
    expect((await channelAccess(roles, ['C1'])).get('C1')?.allowlist).toEqual([{ id: 'U9' }])
  })
})
