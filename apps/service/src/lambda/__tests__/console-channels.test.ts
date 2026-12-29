import { openSession } from '@learnn/collaboration'
import type { Logger } from '@learnn/shared'
import { InMemorySecrets, makeTestConfig } from '@learnn/shared/test-utils'
import { openSqliteStorage } from '@learnn/storage-sqlite'
import { describe, expect, it } from 'vitest'
import { environmentDeps } from '../../environments.js'
import { channelLookups } from '../console-channels.js'
import { createConsoleApi, type ConsoleDeps } from '../console.js'

const URL_ = 'https://console.example'
const NOW = 1_800_000_000_000
const ada = { id: 'g-1', email: 'ada@example.com', name: 'Ada' }
const bob = { id: 'g-2', email: 'bob@example.com', name: 'Bob' }
const eve = { id: 'g-3', email: 'eve@example.com', name: 'Eve' }
const LIST = 'GET /api/channels'
const SAVE = 'PUT /api/channels'
const allowed = {
  models: ['claude-a'],
  efforts: ['low', 'medium', 'high'],
  connectors: ['crm'],
  environments: [],
}
const defaults = { model: 'claude-a', effort: 'high', connectors: [] }
const change = { channelId: 'C1', ...defaults }

/** Ada is org admin; Bob is channel admin of C1; Eve is a member. */
async function setup(over: Partial<ConsoleDeps> = {}) {
  const { collaboration, config } = openSqliteStorage().ports
  const { consoleIdentity, identityLinks, orgRoles, allowlist } = collaboration
  for (const user of [ada, bob, eve]) await consoleIdentity.recordUser(user)
  await orgRoles.seedOrgAdmins([ada.email])
  await orgRoles.claimSeed(ada)
  await identityLinks.link({ user: { teamId: 'T1', userId: 'U2' }, generation: 0, account: bob })
  await allowlist.add('C1', 'U2', 'admin')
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
    offered: async () => ({
      models: ['claude-a'],
      channels: [{ channelId: 'C1', connectors: ['crm'] }, { channelId: '-1001' }],
    }),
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
  return { as, config }
}

describe('channels API (AC1, AC3)', () => {
  it.each([
    ['an org admin', ada],
    ['the channel admin', bob],
  ])('%s saves; everyone signed in then reads the values', async (_, who) => {
    const { as } = await setup()
    expect(await (await as(who))(SAVE, change)).toEqual([200, { status: 'saved' }])
    expect(await (await as(eve))(LIST)).toEqual([
      200,
      {
        channels: [
          {
            channelId: 'C1',
            platform: 'Slack',
            defaults,
            allowed,
            editable: false,
            staleModel: false,
            admins: [{ id: 'U2', name: 'Bob' }],
            allowlist: [],
          },
          {
            channelId: '-1001',
            platform: 'Telegram',
            defaults: {},
            allowed: { ...allowed, connectors: [] },
            editable: false,
            staleModel: false,
            admins: [],
            allowlist: [],
          },
        ],
        linkable: [],
      },
    ])
  })

  const refused = { error: 'channel_admin_required' }
  it.each([
    { by: 'a member', who: eve, body: { ...change, actorId: ada.id }, answer: [403, refused] },
    { by: 'another admin', who: bob, body: { channelId: '-1001' }, answer: [403, refused] },
    {
      by: 'an unknown channel',
      who: ada,
      body: { channelId: 'C9' },
      answer: [404, { error: 'unknown' }],
    },
    { by: 'a malformed body', who: ada, body: '{', answer: [404, { error: 'unknown' }] },
    {
      by: 'a value not allowed',
      who: bob,
      body: { ...change, model: 'x' },
      answer: [422, { error: 'not_allowed', allowed }],
    },
  ])('refuses $by, changing nothing', async ({ who, body, answer }) => {
    const { as, config } = await setup()
    expect(await (await as(who))(SAVE, body)).toEqual(answer)
    expect(await config.listChannelDefaults()).toEqual([])
  })

  it('needs a session, and the console origin to save', async () => {
    const { as, config } = await setup()
    const nobody = await as()
    expect(await nobody(LIST)).toEqual([401, { error: 'unauthorized' }])
    expect(await nobody(SAVE, change)).toEqual([401, { error: 'unauthorized' }])
    const elsewhere = await as(ada, 'https://evil.example')
    expect(await elsewhere(SAVE, change)).toEqual([403, { error: 'forbidden' }])
    expect(await config.listChannelDefaults()).toEqual([])
  })

  it('answers unavailable when the store fails', async () => {
    const { config } = await setup()
    const channelDefaults = {
      ...config,
      putChannelDefaults: () => Promise.reject(new Error('store down')),
    }
    const { as } = await setup({ channelDefaults })
    expect(await (await as(ada))(SAVE, change)).toEqual([503, { error: 'unavailable' }])
  })
})

describe('channels API: repositories (AC4, AC5)', () => {
  const repos = ['org/web', 'org/api']
  const installUrl = 'https://github.com/apps/x/installations/new'

  it('the channel admin saves the list and default; a member only reads them', async () => {
    const { as } = await setup()
    const body = { channelId: 'C1', repos, defaultRepo: 'org/web' }
    expect(await (await as(eve))(SAVE, body)).toEqual([403, { error: 'channel_admin_required' }])
    expect(await (await as(bob))(SAVE, body)).toEqual([200, { status: 'saved' }])
    const [, { channels }] = await (await as(eve))(LIST)
    expect(channels[0]).toMatchObject({
      defaults: { repos, defaultRepo: 'org/web' },
      editable: false,
    })
  })

  it.each([
    [['web'], undefined, { error: 'invalid_repository', repo: 'web' }],
    [
      repos,
      { problem: 'app-missing', cause: 'suspended', installUrl } as const,
      { error: 'repository_refused', repo: 'org/web', problem: 'app-missing', installUrl },
    ],
    [
      repos,
      { problem: 'unavailable' } as const,
      { error: 'repository_refused', repo: 'org/web', problem: 'unavailable' },
    ],
  ])('refuses %j (%j) with the fix, saving nothing', async (named, problem, answer) => {
    const { as, config } = await setup({ repositoryCheck: async () => problem })
    const [status, body] = await (await as(ada))(SAVE, { channelId: 'C1', repos: named })
    expect([status, body]).toEqual([422, expect.objectContaining(answer)])
    expect(await config.listChannelDefaults()).toEqual([])
  })
})

describe('channel lookups with the Slack bot in force (#174)', () => {
  const config = { ...makeTestConfig(), slack: undefined }
  const environment = {
    ...config,
    slack: {
      botToken: 'xoxb-env',
      appToken: 'xapp-env',
      signingSecret: 'sign',
      botUserId: 'UENV',
      botName: 'env',
    },
  }

  function lookups(from: typeof config | typeof environment) {
    const { ports } = openSqliteStorage()
    const secrets = new InMemorySecrets()
    const used: string[] = []
    const read = channelLookups(from, ports.config, secrets, token => async () => {
      used.push(token)
      return { status: 'found', name: 'new' }
    })
    const save = async () =>
      ports.config.putWorkspace({
        client: 'slack',
        botUserId: 'UNEW',
        botName: 'new',
        access: {
          botTokenRef: await secrets.put('slack/bot-token', 'xoxb-new'),
          signingSecretRef: await secrets.put('slack/signing-secret', 'new-signing'),
        },
      })
    return { read, save, secrets, used }
  }

  it('has none on a new installation, then the bot the console saved', async () => {
    const { read, save, used } = lookups(config)
    expect(await read()).toEqual({})
    await save()
    expect(await (await read()).slack?.('C2')).toEqual({ status: 'found', name: 'new' })
    expect(used).toEqual(['xoxb-new'])
  })

  it('uses the environment bot until the console saves another', async () => {
    const { read, save, used } = lookups(environment)
    await (await read()).slack?.('C2')
    await save()
    await (await read()).slack?.('C2')
    expect(used).toEqual(['xoxb-env', 'xoxb-new'])
  })

  it('is unreachable, never the environment bot, while the saved token cannot be read', async () => {
    const { read, save, secrets, used } = lookups(environment)
    await save()
    await secrets.delete('slack/bot-token:1')
    expect(await (await read()).slack?.('C2')).toEqual({ status: 'unreachable' })
    secrets.failing = true
    expect(await (await read()).slack?.('C2')).toEqual({ status: 'unreachable' })
    expect(used).toEqual([])
  })
})
