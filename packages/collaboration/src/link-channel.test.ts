import type { ChannelLookupResult } from '@learnn/shared'
import { openSqliteStorage } from '@learnn/storage-sqlite'
import { describe, expect, it } from 'vitest'
import { linkChannel, lookUpChannel, type LinkChannelDeps } from './link-channel.js'

const ada = { id: 'g-1', email: 'ada@example.com', name: 'Ada' }
const bob = { id: 'g-2', email: 'bob@example.com', name: 'Bob' }
const eve = { id: 'g-3', email: 'eve@example.com', name: 'Eve' }
const C1 = { client: 'slack', channelId: 'C1' } as const
const found: ChannelLookupResult = { status: 'found', name: 'release' }

/** Ada is org admin; Bob is channel admin of C1; Eve is a member. */
async function setup(answer: ChannelLookupResult = found, during = async () => {}) {
  const { collaboration: roles, config } = openSqliteStorage().ports
  for (const user of [ada, bob, eve]) await roles.consoleIdentity.recordUser(user)
  await roles.orgRoles.seedOrgAdmins([ada.email])
  await roles.orgRoles.claimSeed(ada)
  const chat = { teamId: 'T1', userId: 'U2' }
  await roles.identityLinks.link({ user: chat, generation: 0, account: bob })
  await roles.allowlist.add('C1', 'U2', 'admin')
  const looked: string[] = []
  const logs: unknown[] = []
  const lookup = async (id: string) => {
    looked.push(id)
    await during()
    return answer
  }
  const deps: LinkChannelDeps = {
    roles,
    bindings: config,
    lookups: { slack: lookup, telegram: lookup },
    logger: { info: (entry, message) => void logs.push([entry, message]) },
  }
  return { deps, roles, config, looked, logs }
}

describe('link a channel (AC1)', () => {
  it('an org admin sees the name, then links it with no repository and an empty allowlist', async () => {
    const { deps, config, logs } = await setup()
    expect(await lookUpChannel(deps, ada.id, C1)).toEqual(found)
    expect(await config.listBindings()).toEqual([])
    expect(await linkChannel(deps, ada.id, C1)).toEqual({ status: 'linked', name: 'release' })
    expect(await config.listBindings()).toStrictEqual([
      { channelId: 'C1', name: 'release', allowlist: [], admins: [] },
    ])
    expect(logs).toEqual([
      [{ actor: ada.id, channel: 'C1', action: 'link', target: 'C1' }, 'channel linked'],
    ])
  })

  it.each([
    ['the channel admin', bob],
    ['a member', eve],
  ])('refuses %s before asking the client', async (_, who) => {
    const { deps, config, looked, logs } = await setup()
    expect(await lookUpChannel(deps, who.id, C1)).toEqual({ status: 'org-admin-required' })
    expect(await linkChannel(deps, who.id, C1)).toEqual({ status: 'org-admin-required' })
    expect([looked, logs, await config.listBindings()]).toEqual([[], [], []])
  })

  it.each<ChannelLookupResult>([
    { status: 'bad-id' },
    { status: 'unknown' },
    { status: 'not-member' },
    { status: 'unreachable' },
    { status: 'missing-scope', scope: 'groups:read' },
  ])('refuses with the reason: %o', async answer => {
    const { deps, config, logs } = await setup(answer)
    expect(await linkChannel(deps, ada.id, C1)).toEqual(answer)
    expect([logs, await config.listBindings()]).toEqual([[], []])
  })

  it('refuses a channel already linked, keeping its binding', async () => {
    const { deps, config } = await setup()
    const binding = { channelId: 'C1', repo: 'o/r', allowlist: ['U1'], admins: [] }
    await config.putBinding(binding)
    expect(await lookUpChannel(deps, ada.id, C1)).toEqual({ status: 'already-linked' })
    expect(await linkChannel(deps, ada.id, C1)).toEqual({ status: 'already-linked' })
    expect(await config.listBindings()).toEqual([binding])
  })

  it('of two links at once one applies', async () => {
    const { deps, logs } = await setup()
    const outcomes = await Promise.all([1, 2].map(() => linkChannel(deps, ada.id, C1)))
    expect(outcomes.map(o => o.status).sort()).toEqual(['already-linked', 'linked'])
    expect(logs).toHaveLength(1)
  })

  it('changes nothing when the role is lost during the lookup', async () => {
    const lost = { now: async () => {} }
    const { deps, roles, config } = await setup(found, () => lost.now())
    await roles.orgRoles.changeOrgAdmin({ actorId: ada.id, targetId: eve.id, action: 'add' })
    const change = { actorId: eve.id, targetId: ada.id, action: 'remove' } as const
    lost.now = async () => void (await roles.orgRoles.changeOrgAdmin(change))
    expect(await linkChannel(deps, ada.id, C1)).toEqual({ status: 'org-admin-required' })
    expect(await config.listBindings()).toEqual([])
  })

  it('a client the service does not run is unreachable', async () => {
    const { deps } = await setup()
    const telegram = { client: 'telegram', channelId: '-1001' } as const
    const only = { ...deps, lookups: { slack: deps.lookups.slack } }
    expect(await linkChannel(only, ada.id, telegram)).toEqual({ status: 'unreachable' })
  })

  it('logs nothing when the store fails', async () => {
    const { deps, logs } = await setup()
    const bindings = { ...deps.bindings, addBinding: () => Promise.reject(new Error('down')) }
    await expect(linkChannel({ ...deps, bindings }, ada.id, C1)).rejects.toThrow('down')
    expect(logs).toEqual([])
  })
})
