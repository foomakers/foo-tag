import { bindingReader, openSession } from '@learnn/collaboration'
import { createLogger, type ChannelLookupResult, type StoragePorts } from '@learnn/shared'
import { InMemorySecrets } from '@learnn/shared/test-utils'
import { createStoragePorts } from '@learnn/storage-dynamodb'
import { openTestTable, testEndpoint } from '@learnn/storage-dynamodb/test-utils'
import { openSqliteStorage } from '@learnn/storage-sqlite'
import { describe, expect, it, onTestFinished } from 'vitest'
import { createConsoleHandler } from '../console.js'

const URL_ = 'https://console.example'
const environment = {
  SLACK_BOT_TOKEN: 'xoxb-secret',
  SLACK_APP_TOKEN: 'xapp-1',
  SLACK_SIGNING_SECRET: 'sign',
  SLACK_BOT_USER_ID: 'UBOT',
  SLACK_BOT_NAME: 'tag',
  ANTHROPIC_API_KEY: 'sk-1',
  ANTHROPIC_MODEL: 'claude-x',
  FOO_TAG_CHANNELS: JSON.stringify([
    { channelId: 'C1', repo: 'o/r', allowlist: [], admins: ['U2'] },
  ]),
  CONSOLE_GOOGLE_CLIENT_ID: 'client-1',
  CONSOLE_GOOGLE_CLIENT_SECRET: 'secret-1',
  CONSOLE_COMPANY_DOMAIN: 'example.com',
  CONSOLE_URL: URL_,
}
const ada = { id: 'g-1', email: 'ada@example.com', name: 'Ada' }
const bob = { id: 'g-2', email: 'bob@example.com', name: 'Bob' }
const eve = { id: 'g-3', email: 'eve@example.com', name: 'Eve' }
const LIST = 'GET /api/channels'
const LOOKUP = 'POST /api/channels/lookup'
const LINK = 'POST /api/channels/link'
const ACCESS = 'PUT /api/channels/access'
const C2 = { client: 'slack', channelId: 'C2' }
const addU9 = { channelId: 'C1', userId: 'U9', action: 'add' }
const orgAdminOnly = [403, { error: 'org_admin_required' }]
const adminOnly = [403, { error: 'channel_admin_required' }]

const adapters: [string, boolean, () => Promise<StoragePorts>][] = [
  ['SQLite', false, async () => openSqliteStorage().ports],
  [
    'DynamoDB',
    !testEndpoint(),
    async () => {
      const t = await openTestTable()
      onTestFinished(() => t.drop())
      return createStoragePorts(t.table)
    },
  ],
]

/** The deployed handler, chat clients aside. Ada is org admin, Bob admin of C1, Eve a member. */
async function setup(
  answer: ChannelLookupResult = { status: 'found', name: 'new' },
  open = async () => openSqliteStorage().ports,
) {
  const ports = await open()
  const { consoleIdentity, orgRoles, identityLinks, allowlist } = ports.collaboration
  for (const user of [ada, bob, eve]) await consoleIdentity.recordUser(user)
  await orgRoles.seedOrgAdmins([ada.email])
  await orgRoles.claimSeed(ada)
  await identityLinks.link({ user: { teamId: 'T1', userId: 'U2' }, generation: 0, account: bob })
  await allowlist.add('C1', 'U2', 'admin')
  const seen: string[] = []
  const handler = createConsoleHandler(
    {
      env: { ENV_PARAMETER: '/p/env' },
      secrets: { read: async () => JSON.stringify(environment) },
      openPorts: async () => ports,
    },
    {
      keys: new InMemorySecrets(),
      logger: createLogger('info', { write: line => void seen.push(line) }),
      lookups: { slack: async () => answer },
    },
  )
  const as = async (user?: { id: string }, origin = URL_) => {
    const now = Date.now()
    const session = user && (await openSession(consoleIdentity, user.id, { now, sessionHours: 8 }))
    return async (route: string, body?: unknown) => {
      const [method = '', rawPath = ''] = route.split(' ')
      const res = await handler({
        rawPath,
        rawQueryString: '',
        headers: { origin },
        ...(session && { cookies: [`__Host-footag_session=${session.token}`] }),
        requestContext: { http: { method } },
        ...(body !== undefined && { body: JSON.stringify(body) }),
      })
      seen.push(res.body ?? '')
      return [res.statusCode, JSON.parse(res.body ?? 'null')]
    }
  }
  return { as, ports, seen }
}

describe.each(adapters)('console API: link a channel on %s (AC1)', (_, skip, open) => {
  it.skipIf(skip)('gives the name first, then links and lists the channel', async () => {
    const { as, ports, seen } = await setup(undefined, open)
    const asAda = await as(ada)
    expect(await asAda(LOOKUP, C2)).toEqual([200, { name: 'new' }])
    expect(await ports.config.getBinding('C2')).toBeUndefined()
    expect(await asAda(LINK, C2)).toEqual([200, { status: 'linked', name: 'new' }])
    const [, { channels, linkable }] = await asAda(LIST)
    expect(linkable).toEqual(['slack'])
    expect(channels).toMatchObject([
      { channelId: 'C1', admins: [{ id: 'U2', name: 'Bob' }], allowlist: [] },
      { channelId: 'C2', name: 'new', platform: 'Slack', admins: [], allowlist: [] },
    ])
    expect(await bindingReader(ports.config, { onError: () => {} }).isKnown('C2')).toBe(true)
    expect(await asAda(LINK, C2)).toEqual([409, { error: 'already_linked' }])
    expect(seen.join()).not.toContain('xoxb-secret')
  })

  it.skipIf(skip)('a linked channel can be used by every other page', async () => {
    const { as } = await setup(undefined, open)
    const asAda = await as(ada)
    await asAda(LINK, C2)
    expect((await asAda('PUT /api/channels', { channelId: 'C2', effort: 'low' }))[0]).toBe(200)
    expect((await asAda('GET /api/users'))[1].channels).toEqual(['C1', 'C2'])
    expect((await asAda('GET /api/connectors'))[1].channels).toEqual(['C1', 'C2'])
    const role = { userId: bob.id, role: 'channel-admin', channelId: 'C2', action: 'add' }
    expect((await asAda('POST /api/roles', role))[0]).toBe(200)
    expect((await (await as(bob))(ACCESS, { ...addU9, channelId: 'C2' }))[0]).toBe(200)
  })

  it.skipIf(skip)('org and channel admins change the access (AC2)', async () => {
    const { as, ports } = await setup(undefined, open)
    const { allowlist } = ports.collaboration
    for (const who of [ada, bob]) {
      const send = await as(who)
      expect(await send(ACCESS, addU9)).toEqual([200, { status: 'applied' }])
      expect(await allowlist.isAllowed('C1', 'U9')).toBe(true)
      expect(await send(ACCESS, { ...addU9, action: 'remove' })).toEqual([
        200,
        { status: 'applied' },
      ])
      expect(await allowlist.isAllowed('C1', 'U9')).toBe(false)
    }
  })
})

describe('console API: refusals (AC1, AC3)', () => {
  it.each<[ChannelLookupResult, unknown[]]>([
    [{ status: 'bad-id' }, [422, { error: 'bad_id' }]],
    [{ status: 'unknown' }, [404, { error: 'unknown_channel' }]],
    [{ status: 'not-member' }, [422, { error: 'not_member' }]],
    [{ status: 'unreachable' }, [422, { error: 'unreachable' }]],
    [
      { status: 'missing-scope', scope: 'groups:read' },
      [422, { error: 'missing_scope', scope: 'groups:read' }],
    ],
  ])('says why a channel cannot be linked: %o', async (answer, expected) => {
    const { as, ports } = await setup(answer)
    const asAda = await as(ada)
    expect(await asAda(LOOKUP, C2)).toEqual(expected)
    expect(await asAda(LINK, C2)).toEqual(expected)
    expect((await ports.config.listBindings()).map(b => b.channelId)).toEqual(['C1'])
  })

  it.each([undefined, {}, { client: 'irc', channelId: 'C2' }, { client: 'slack', channelId: 7 }])(
    'refuses the body %o',
    async body => {
      const { as } = await setup()
      expect(await (await as(ada))(LINK, body)).toEqual([422, { error: 'bad_id' }])
    },
  )

  it.each([
    [{ ...addU9, channelId: 'C9' }, [404, { error: 'unknown' }]],
    [{ ...addU9, userId: '42' }, [422, { error: 'invalid_user' }]],
    [{ ...addU9, action: 'x' }, [422, { error: 'invalid_change' }]],
  ])('refuses the access change %o', async (body, expected) => {
    const { as } = await setup()
    expect(await (await as(ada))(ACCESS, body)).toEqual(expected)
  })

  it('a member reads everything and changes nothing, whatever the body claims', async () => {
    const { as, ports } = await setup()
    const asEve = await as(eve)
    const [status, { channels, linkable }] = await asEve(LIST)
    expect([status, linkable]).toEqual([200, []])
    expect(channels).toMatchObject([{ editable: false, admins: [{ id: 'U2', name: 'Bob' }] }])
    const forged = { actorId: ada.id }
    expect(await asEve(LOOKUP, { ...C2, ...forged })).toEqual(orgAdminOnly)
    expect(await asEve(LINK, { ...C2, ...forged })).toEqual(orgAdminOnly)
    expect(await (await as(bob))(LINK, C2)).toEqual(orgAdminOnly)
    expect(await asEve(ACCESS, { ...addU9, ...forged })).toEqual(adminOnly)
    expect(await ports.collaboration.allowlist.isAllowed('C1', 'U9')).toBe(false)
    expect(await ports.config.getBinding('C2')).toBeUndefined()
  })

  it('needs a session and the console origin', async () => {
    const { as } = await setup()
    const nobody = await as()
    const elsewhere = await as(ada, 'https://evil.example')
    for (const [route, body] of [
      [LOOKUP, C2],
      [LINK, C2],
      [ACCESS, addU9],
    ] as const) {
      expect(await nobody(route, body)).toEqual([401, { error: 'unauthorized' }])
      expect(await elsewhere(route, body)).toEqual([403, { error: 'forbidden' }])
    }
  })

  it('is unavailable when the store fails, linking nothing', async () => {
    const { as, ports } = await setup()
    const asAda = await as(ada)
    await asAda(LIST)
    ports.config.addBinding = () => Promise.reject(new Error('store down'))
    expect(await asAda(LINK, C2)).toEqual([503, { error: 'unavailable' }])
    expect(await ports.config.getBinding('C2')).toBeUndefined()
  })
})
