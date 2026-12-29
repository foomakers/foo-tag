import { expect, it } from 'vitest'
import type { CollaborationStore, StorageFactory } from './index.js'

const fresh = async (factory: StorageFactory): Promise<CollaborationStore> =>
  (await factory()).ports.collaboration

const ada = { id: 'g-1', email: 'ada@example.com', name: 'Ada' }
const bob = { id: 'g-2', email: 'bob@example.com', name: 'Bob' }
const eve = { id: 'g-3', email: 'eve@example.com', name: 'Eve' }

/** Ada is the only org admin, from the seed. */
async function seeded(factory: StorageFactory): Promise<CollaborationStore> {
  const store = await fresh(factory)
  await store.orgRoles.seedOrgAdmins([ada.email])
  await store.orgRoles.claimSeed(ada)
  return store
}

function seedTests(factory: StorageFactory): void {
  it('makes a seeded email org admin at its first claim, whatever the case', async () => {
    const { orgRoles } = await fresh(factory)
    await orgRoles.seedOrgAdmins([ada.email, bob.email])
    expect(await orgRoles.listOrgAdmins()).toEqual([])
    await orgRoles.claimSeed({ ...ada, email: 'Ada@Example.com' })
    await orgRoles.claimSeed(eve)
    expect(await orgRoles.isOrgAdmin(ada.id)).toBe(true)
    expect(await orgRoles.isOrgAdmin(eve.id)).toBe(false)
    expect(await orgRoles.listOrgAdmins()).toEqual([ada.id])
  })

  it('applies one seed: a later one writes nothing, an empty one leaves room for it', async () => {
    const { orgRoles } = await fresh(factory)
    await orgRoles.claimSeed(ada)
    await orgRoles.seedOrgAdmins([])
    await orgRoles.seedOrgAdmins([ada.email])
    await orgRoles.seedOrgAdmins([ada.email, eve.email])
    await orgRoles.claimSeed(ada)
    await orgRoles.claimSeed(eve)
    expect(await orgRoles.listOrgAdmins()).toEqual([ada.id])
  })

  it('honours a seeded email once: neither a removed admin nor another account gets it back', async () => {
    const { orgRoles } = await fresh(factory)
    await orgRoles.seedOrgAdmins([ada.email, bob.email])
    await orgRoles.claimSeed(ada)
    await orgRoles.claimSeed(bob)
    await orgRoles.changeOrgAdmin({ actorId: bob.id, targetId: ada.id, action: 'remove' })
    await orgRoles.seedOrgAdmins([ada.email])
    await orgRoles.claimSeed(ada)
    await orgRoles.claimSeed({ ...eve, email: ada.email })
    expect(await orgRoles.listOrgAdmins()).toEqual([bob.id])
  })
}

function orgAdminTests(factory: StorageFactory): void {
  it('lists the accounts recorded at sign-in', async () => {
    const { orgRoles, consoleIdentity } = await fresh(factory)
    expect(await orgRoles.listAccounts()).toEqual([])
    await consoleIdentity.recordUser(bob)
    await consoleIdentity.recordUser(ada)
    expect(await orgRoles.listAccounts()).toEqual([ada, bob])
  })

  it('lets an org admin give and remove the role', async () => {
    const { orgRoles } = await seeded(factory)
    const change = { actorId: ada.id, targetId: bob.id }
    expect(await orgRoles.changeOrgAdmin({ ...change, action: 'add' })).toBe('applied')
    expect(await orgRoles.changeOrgAdmin({ ...change, action: 'add' })).toBe('applied')
    expect(await orgRoles.listOrgAdmins()).toEqual([ada.id, bob.id])
    expect(await orgRoles.changeOrgAdmin({ ...change, action: 'remove' })).toBe('applied')
    expect(await orgRoles.changeOrgAdmin({ ...change, action: 'remove' })).toBe('applied')
    expect(await orgRoles.isOrgAdmin(bob.id)).toBe(false)
  })

  it('changes nothing for anyone else, seeded or not', async () => {
    const empty = (await fresh(factory)).orgRoles
    const self = { actorId: eve.id, targetId: eve.id, action: 'add' } as const
    expect(await empty.changeOrgAdmin(self)).toBe('org-admin-required')
    const { orgRoles } = await seeded(factory)
    expect(await orgRoles.changeOrgAdmin(self)).toBe('org-admin-required')
    expect(
      await orgRoles.changeOrgAdmin({ actorId: eve.id, targetId: ada.id, action: 'remove' }),
    ).toBe('org-admin-required')
    expect(await orgRoles.listOrgAdmins()).toEqual([ada.id])
  })

  it('keeps the last org admin, also when two leave at once', async () => {
    const { orgRoles } = await seeded(factory)
    const leave = (id: string) =>
      orgRoles.changeOrgAdmin({ actorId: id, targetId: id, action: 'remove' })
    expect(await leave(ada.id)).toBe('last-org-admin')
    await orgRoles.changeOrgAdmin({ actorId: ada.id, targetId: bob.id, action: 'add' })
    const outcomes = await Promise.all([leave(ada.id), leave(bob.id)])
    expect(outcomes.sort()).toEqual(['applied', 'last-org-admin'])
    expect(await orgRoles.listOrgAdmins()).toHaveLength(1)
  })
}

function channelAdminTests(factory: StorageFactory): void {
  const change = { actorId: ada.id, channelId: 'C1', targetId: 'U1', grant: 'admin' } as const

  it('lets an org admin give and remove channel admin of any channel', async () => {
    const { allowlist } = await seeded(factory)
    expect(await allowlist.changeGrantAsOrgAdmin({ ...change, action: 'add' })).toBe('applied')
    expect(await allowlist.isAdmin('C1', 'U1')).toBe(true)
    expect(await allowlist.isAdmin('C2', 'U1')).toBe(false)
    expect(await allowlist.changeGrantAsOrgAdmin({ ...change, action: 'remove' })).toBe('applied')
    expect(await allowlist.changeGrantAsOrgAdmin({ ...change, action: 'remove' })).toBe('applied')
    expect(await allowlist.isAllowed('C1', 'U1')).toBe(false)
    expect(await allowlist.list('C1')).toEqual([])
  })

  it('keeps the explicit allowlist entry when channel admin is removed', async () => {
    const { allowlist } = await seeded(factory)
    await allowlist.seedFromConfig({ channelId: 'C1', allowlist: ['U1'], admins: ['U1'] })
    expect(await allowlist.changeGrantAsOrgAdmin({ ...change, action: 'remove' })).toBe('applied')
    expect(await allowlist.isAdmin('C1', 'U1')).toBe(false)
    expect(await allowlist.isAllowed('C1', 'U1')).toBe(true)
  })

  it('changes no grant for anyone else, a channel admin or a former org admin included', async () => {
    const { allowlist, orgRoles } = await seeded(factory)
    await allowlist.seedFromConfig({ channelId: 'C1', allowlist: [], admins: ['U1'] })
    await orgRoles.changeOrgAdmin({ actorId: ada.id, targetId: bob.id, action: 'add' })
    await orgRoles.changeOrgAdmin({ actorId: bob.id, targetId: ada.id, action: 'remove' })
    for (const actorId of ['U1', eve.id, ada.id]) {
      const give = { ...change, actorId, targetId: 'U2', action: 'add' } as const
      expect(await allowlist.changeGrantAsOrgAdmin(give)).toBe('org-admin-required')
      const entry = { ...give, grant: 'allowlist' } as const
      expect(await allowlist.changeGrantAsOrgAdmin(entry)).toBe('org-admin-required')
      const remove = { ...change, actorId, action: 'remove' } as const
      expect(await allowlist.changeGrantAsOrgAdmin(remove)).toBe('org-admin-required')
    }
    expect(await allowlist.list('C1')).toEqual([{ slackUserId: 'U1', isAdmin: true }])
  })
}

function explicitEntryTest(factory: StorageFactory): void {
  it('lets an org admin change the explicit entry, leaving channel admin alone (#176)', async () => {
    const { allowlist } = await seeded(factory)
    const entry = { actorId: ada.id, channelId: 'C1', targetId: 'U1', grant: 'allowlist' } as const
    expect(await allowlist.changeGrantAsOrgAdmin({ ...entry, action: 'add' })).toBe('applied')
    expect(await allowlist.list('C1')).toEqual([{ slackUserId: 'U1', isAdmin: false }])
    expect(await allowlist.changeGrantAsOrgAdmin({ ...entry, action: 'remove' })).toBe('applied')
    expect(await allowlist.isAllowed('C1', 'U1')).toBe(false)
    await allowlist.add('C1', 'U1', 'admin')
    await allowlist.changeGrantAsOrgAdmin({ ...entry, action: 'add' })
    await allowlist.changeGrantAsOrgAdmin({ ...entry, action: 'remove' })
    expect(await allowlist.list('C1')).toEqual([{ slackUserId: 'U1', isAdmin: true }])
    await allowlist.remove('C1', 'U1', 'admin')
    expect(await allowlist.isAllowed('C1', 'U1')).toBe(false)
  })
}

function linkListTest(factory: StorageFactory): void {
  it('lists the links of every account and workspace, without the unlinked ones', async () => {
    const { identityLinks } = await fresh(factory)
    const [slack, telegram] = [
      { teamId: 'T1', userId: 'U1' },
      { teamId: 'telegram', userId: '42' },
    ]
    expect(await identityLinks.listLinks()).toEqual([])
    await identityLinks.link({ user: slack, generation: 0, account: ada })
    await identityLinks.link({ user: telegram, generation: 0, account: ada })
    const other = { teamId: 'T1', userId: 'U2' }
    await identityLinks.link({ user: other, generation: 0, account: bob })
    await identityLinks.unlink(other, 0)
    expect(await identityLinks.listLinks()).toEqual([
      { accountId: ada.id, user: slack },
      { accountId: ada.id, user: telegram },
    ])
  })
}

/** Org roles: one seed, conditional writes, one org admin always remains. */
export function orgRoleTests(factory: StorageFactory): void {
  seedTests(factory)
  orgAdminTests(factory)
  channelAdminTests(factory)
  explicitEntryTest(factory)
  linkListTest(factory)
}
