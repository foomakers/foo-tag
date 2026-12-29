import { openSqliteStorage } from '@learnn/storage-sqlite'
import { describe, expect, it } from 'vitest'
import { can, changeRole, listUsers, type Permission, type RoleChange } from './roles.js'

const ada = { id: 'g-1', email: 'ada@example.com', name: 'Ada' }
const bob = { id: 'g-2', email: 'bob@example.com', name: 'Bob' }
const eve = { id: 'g-3', email: 'eve@example.com', name: 'Eve' }
const ENG = 'C1'
const DATA = 'C2'
const RELEASE = '-1001'
const channels = [ENG, DATA, RELEASE]

/** Ada is org admin; Bob is linked on both clients; Eve is linked on none. */
async function setup() {
  const stores = openSqliteStorage().ports.collaboration
  for (const user of [ada, bob, eve]) await stores.consoleIdentity.recordUser(user)
  await stores.orgRoles.seedOrgAdmins([ada.email])
  await stores.orgRoles.claimSeed(ada)
  const link = (teamId: string, userId: string, account = bob) =>
    stores.identityLinks.link({ user: { teamId, userId }, generation: 0, account })
  await link('T1', 'U2')
  await link('telegram', '42')
  const allowed = async (who: { id: string }) => {
    const all: Permission[] = [
      ...channels.flatMap(channelId => [
        { action: 'tune', channelId } as const,
        { action: 'channel-defaults', channelId } as const,
      ]),
      { action: 'org-defaults' },
      { action: 'roles' },
    ]
    const granted = []
    for (const p of all)
      if (await can(stores, who.id, p))
        granted.push('channelId' in p ? `${p.action} ${p.channelId}` : p.action)
    return granted
  }
  const change = (over: Partial<RoleChange>) =>
    changeRole(stores, channels, {
      actorId: ada.id,
      targetId: bob.id,
      action: 'add',
      role: { kind: 'org-admin' },
      ...over,
    })
  return { stores, link, allowed, change }
}

describe('permission guard (AC2, AC3)', () => {
  it('lets a member tune the threads of their channels only', async () => {
    const { stores, allowed } = await setup()
    expect(await allowed(bob)).toEqual([])
    await stores.allowlist.add(ENG, 'U2', 'allowlist')
    expect(await allowed(bob)).toEqual(['tune C1'])
    await stores.allowlist.add(RELEASE, '42', 'allowlist')
    expect(await allowed(bob)).toEqual(['tune C1', 'tune -1001'])
  })

  it('adds the defaults of the channels a channel admin administers, on that client', async () => {
    const { stores, allowed } = await setup()
    await stores.allowlist.add(ENG, 'U2', 'allowlist')
    await stores.allowlist.add(RELEASE, '42', 'admin')
    expect(await allowed(bob)).toEqual(['tune C1', 'tune -1001', 'channel-defaults -1001'])
  })

  it('takes the chat user of the channel’s own client', async () => {
    const { stores, allowed } = await setup()
    await stores.allowlist.add(ENG, '42', 'admin')
    await stores.allowlist.add(RELEASE, 'U2', 'admin')
    expect(await allowed(bob)).toEqual([])
  })

  it('gives an org admin everything, linked or not', async () => {
    const { allowed } = await setup()
    expect(await allowed(ada)).toHaveLength(8)
  })

  it('gives nothing to an unlinked account, whatever the grants of others', async () => {
    const { stores, allowed } = await setup()
    await stores.allowlist.add(ENG, 'U2', 'admin')
    expect(await allowed(eve)).toEqual([])
  })

  it('gives nothing when two workspaces of one client claim the account', async () => {
    const { stores, link, allowed, change } = await setup()
    await stores.allowlist.add(ENG, 'U2', 'admin')
    await link('T2', 'U9')
    expect(await allowed(bob)).toEqual([])
    expect(await change({ role: { kind: 'channel-admin', channelId: ENG } })).toBe('link-required')
  })

  it('follows a change at the next check, unlink included', async () => {
    const { stores, allowed, change } = await setup()
    const role = { kind: 'channel-admin', channelId: ENG } as const
    await change({ role })
    expect(await allowed(bob)).toEqual(['tune C1', 'channel-defaults C1'])
    await change({ role, action: 'remove' })
    expect(await allowed(bob)).toEqual([])
    await change({ role })
    await stores.identityLinks.unlink({ teamId: 'T1', userId: 'U2' }, 0)
    expect(await allowed(bob)).toEqual([])
  })
})

describe('role changes (AC1, AC3)', () => {
  it('lists every account with its linked clients and roles', async () => {
    const { stores, change } = await setup()
    await change({ role: { kind: 'channel-admin', channelId: RELEASE } })
    await change({ role: { kind: 'channel-admin', channelId: ENG } })
    expect(await listUsers(stores, channels)).toEqual([
      { ...ada, workspaces: [], orgAdmin: true, adminOf: [] },
      { ...bob, workspaces: ['T1', 'telegram'], orgAdmin: false, adminOf: [ENG, RELEASE] },
      { ...eve, workspaces: [], orgAdmin: false, adminOf: [] },
    ])
  })

  it('gives and removes org admin, never the last one', async () => {
    const { change, allowed } = await setup()
    expect(await change({ targetId: ada.id, action: 'remove' })).toBe('last-org-admin')
    expect(await change({})).toBe('applied')
    expect(await change({ actorId: bob.id, targetId: ada.id, action: 'remove' })).toBe('applied')
    expect(await allowed(ada)).toEqual([])
  })

  it('refuses channel admin without a chat user linked on that client', async () => {
    const { stores, change } = await setup()
    const role = { kind: 'channel-admin', channelId: ENG } as const
    expect(await change({ targetId: eve.id, role })).toBe('link-required')
    expect(await stores.allowlist.list(ENG)).toEqual([])
  })

  it('refuses every change of anyone else, a channel admin included', async () => {
    const { stores, change } = await setup()
    await stores.allowlist.add(ENG, 'U2', 'admin')
    const role = { kind: 'channel-admin', channelId: ENG } as const
    for (const over of [
      { targetId: bob.id },
      { targetId: 'nobody' },
      { role },
      { role, targetId: eve.id },
    ])
      expect(await change({ ...over, actorId: bob.id })).toBe('org-admin-required')
    expect(await stores.orgRoles.listOrgAdmins()).toEqual([ada.id])
  })

  it('refuses an account or a channel it does not know', async () => {
    const { stores, change } = await setup()
    expect(await change({ targetId: 'nobody' })).toBe('unknown')
    expect(await change({ role: { kind: 'channel-admin', channelId: 'C9' } })).toBe('unknown')
    expect(await stores.orgRoles.listOrgAdmins()).toEqual([ada.id])
  })
})
