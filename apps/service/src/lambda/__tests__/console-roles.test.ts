import { openSession } from '@learnn/collaboration'
import type { Logger } from '@learnn/shared'
import { makeTestConfig } from '@learnn/shared/test-utils'
import { openSqliteStorage } from '@learnn/storage-sqlite'
import { describe, expect, it } from 'vitest'
import { environmentDeps } from '../../environments.js'
import { createConsoleApi, type ConsoleDeps } from '../console.js'

const URL_ = 'https://console.example'
const NOW = 1_800_000_000_000
const ada = { id: 'g-1', email: 'ada@example.com', name: 'Ada' }
const bob = { id: 'g-2', email: 'bob@example.com', name: 'Bob' }
const eve = { id: 'g-3', email: 'eve@example.com', name: 'Eve' }
const USERS = 'GET /api/users'
const ROLES = 'POST /api/roles'
const orgAdmin = { role: 'org-admin', action: 'add' }
const channelAdmin = { role: 'channel-admin', channelId: 'C1', action: 'add' }
const forbidden = [403, { error: 'org_admin_required' }]

/** Ada is org admin; Bob is linked on Slack and channel admin of C2; Eve is a member with no link. */
async function setup(over: Partial<ConsoleDeps> = {}) {
  const { collaboration, config } = openSqliteStorage().ports
  const { consoleIdentity, identityLinks, orgRoles, allowlist } = collaboration
  for (const user of [ada, bob, eve]) await consoleIdentity.recordUser(user)
  await orgRoles.seedOrgAdmins([ada.email])
  await orgRoles.claimSeed(ada)
  await identityLinks.link({ user: { teamId: 'T1', userId: 'U2' }, generation: 0, account: bob })
  await allowlist.add('C2', 'U2', 'admin')
  for (const channelId of ['C1', 'C2', '-1001'])
    await config.putBinding({ channelId, allowlist: [], admins: [] })
  const api = createConsoleApi({
    config: {
      googleClientId: 'client-1',
      googleClientSecret: 'secret-1',
      companyDomain: 'example.com',
      url: URL_,
      sessionHours: 8,
    },
    store: consoleIdentity,
    orgRoles,
    allowlist,
    bindings: config,
    lookups: async () => ({}),
    channelDefaults: config,
    environments: environmentDeps(makeTestConfig(), config),
    offered: async () => ({ models: [], channels: [] }),
    google: { exchangeCode: () => Promise.reject(new Error('unused')) },
    now: () => NOW,
    logger: { info() {}, warn() {}, error() {}, debug() {} } as unknown as Logger,
    links: identityLinks,
    ...over,
  })
  const as = async (user?: { id: string }, origin = URL_) => {
    const token =
      user && (await openSession(consoleIdentity, user.id, { now: NOW, sessionHours: 8 })).token
    return async (route: string, body?: unknown) => {
      const [method = '', rawPath = ''] = route.split(' ')
      const res = await api({
        rawPath,
        rawQueryString: '',
        headers: { origin },
        ...(token && { cookies: [`__Host-footag_session=${token}`] }),
        requestContext: { http: { method } },
        ...(body !== undefined && { body: typeof body === 'string' ? body : JSON.stringify(body) }),
      })
      return [res.statusCode, JSON.parse(res.body ?? 'null')]
    }
  }
  return { as, orgRoles, allowlist }
}

describe('console API: users and roles (AC1, AC3)', () => {
  it('lists accounts, linked clients, roles and channels to an org admin', async () => {
    const { as } = await setup()
    expect(await (await as(ada))(USERS)).toEqual([
      200,
      {
        users: [
          { ...ada, platforms: [], orgAdmin: true, adminOf: [] },
          { ...bob, platforms: ['Slack'], orgAdmin: false, adminOf: ['C2'] },
          { ...eve, platforms: [], orgAdmin: false, adminOf: [] },
        ],
        channels: ['-1001', 'C1', 'C2'],
      },
    ])
  })

  it('applies a change from the next request of that user, on a session already open', async () => {
    const { as, allowlist } = await setup()
    const [asAda, asBob] = [await as(ada), await as(bob)]
    expect(await asBob(USERS)).toEqual(forbidden)
    expect(await asAda(ROLES, { userId: bob.id, ...orgAdmin })).toEqual([
      200,
      { status: 'applied' },
    ])
    expect((await asBob(USERS))[0]).toBe(200)
    await asAda(ROLES, { userId: bob.id, ...orgAdmin, action: 'remove' })
    expect(await asBob(USERS)).toEqual(forbidden)
    await asAda(ROLES, { userId: bob.id, ...channelAdmin })
    expect(await allowlist.isAdmin('C1', 'U2')).toBe(true)
    await asAda(ROLES, { userId: bob.id, ...channelAdmin, action: 'remove' })
    expect(await allowlist.isAdmin('C1', 'U2')).toBe(false)
  })

  it.each([
    ['a member', eve],
    ['a channel admin', bob],
  ])('refuses %s, whoever the request claims to be, and changes nothing', async (_, user) => {
    const { as, orgRoles, allowlist } = await setup()
    const send = await as(user)
    const forged = { actorId: ada.id, email: ada.email, userId: user.id }
    expect(await send(USERS)).toEqual(forbidden)
    expect(await send(ROLES, { ...forged, ...orgAdmin })).toEqual(forbidden)
    expect(await send(ROLES, { ...forged, ...channelAdmin })).toEqual(forbidden)
    expect(await send(ROLES, { ...forged, ...channelAdmin, channelId: 'C2' })).toEqual(forbidden)
    expect(await orgRoles.listOrgAdmins()).toEqual([ada.id])
    expect(await allowlist.list('C1')).toEqual([])
  })

  it('needs a session and the console origin', async () => {
    const { as, orgRoles } = await setup()
    const body = { userId: bob.id, ...orgAdmin }
    const nobody = await as()
    expect((await nobody(USERS))[0]).toBe(401)
    expect((await nobody(ROLES, body))[0]).toBe(401)
    expect((await (await as(ada, 'https://evil.example'))(ROLES, body))[0]).toBe(403)
    expect(await orgRoles.listOrgAdmins()).toEqual([ada.id])
  })

  it('says why a change is refused', async () => {
    const { as, orgRoles } = await setup()
    const send = await as(ada)
    expect(await send(ROLES, { userId: ada.id, ...orgAdmin, action: 'remove' })).toEqual([
      409,
      { error: 'last_org_admin' },
    ])
    expect(await send(ROLES, { userId: eve.id, ...channelAdmin })).toEqual([
      409,
      { error: 'link_required' },
    ])
    expect(await send(ROLES, { userId: bob.id, ...channelAdmin, channelId: '-1001' })).toEqual([
      409,
      { error: 'link_required' },
    ])
    expect(await send(ROLES, { userId: 'nobody', ...orgAdmin })).toEqual([
      404,
      { error: 'unknown' },
    ])
    expect(await orgRoles.listOrgAdmins()).toEqual([ada.id])
  })

  it.each([
    '',
    '{',
    'null',
    '[]',
    '{}',
    { userId: bob.id },
    { userId: bob.id, role: 'owner', action: 'add' },
    { userId: bob.id, role: 'org-admin', action: 'toggle' },
    { userId: bob.id, role: 'channel-admin', action: 'add' },
    { userId: 1, role: 'org-admin', action: 'add' },
  ])('refuses the malformed body %j', async body => {
    const { as, orgRoles } = await setup()
    expect(await (await as(ada))(ROLES, body)).toEqual([400, { error: 'invalid_change' }])
    expect(await orgRoles.listOrgAdmins()).toEqual([ada.id])
  })

  it('changes nothing and says so when the store fails', async () => {
    const { orgRoles } = await setup()
    const failing = {
      listAccounts: orgRoles.listAccounts.bind(orgRoles),
      isOrgAdmin: async () => true,
      changeOrgAdmin: () => Promise.reject(new Error('store down')),
    } as unknown as ConsoleDeps['orgRoles']
    const { as } = await setup({ orgRoles: failing })
    const res = await (await as(ada))(ROLES, { userId: bob.id, ...orgAdmin })
    expect(res).toEqual([503, { error: 'unavailable' }])
  })
})
