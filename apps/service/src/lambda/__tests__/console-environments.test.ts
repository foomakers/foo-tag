import { openSession } from '@learnn/collaboration'
import type { Logger, ProviderSettings } from '@learnn/shared'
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
const LIST = 'GET /api/environments'
const SAVE = 'PUT /api/environments'
const DEFAULT = 'PUT /api/environments/default'
const providers: ProviderSettings = {
  models: [
    { id: 'claude-a', provider: 'anthropic' },
    { id: 'gpt-a', provider: 'openai', inputLimit: 1000 },
    { id: 'or-off', provider: 'openrouter', inputLimit: 1000 },
  ],
  defaultModel: 'claude-a',
}
const chat = makeTestConfig({ providers, openai: { apiKey: 'k' } })
const fields = {
  name: 'Web',
  agent: 'pi',
  provider: 'openai',
  model: 'gpt-a',
  setupScript: 'pnpm install',
  variables: [{ name: 'NODE_ENV', value: 'test' }],
}
const SECRET = 'sk-ant-api03-abcdefghijklmnopqrstuvwxyz'

/** Ada is org admin; Bob is channel admin of C1; Eve is a member. */
async function setup(over: (d: ConsoleDeps['environments']) => object = () => ({})) {
  const { collaboration, config } = openSqliteStorage().ports
  const { consoleIdentity, identityLinks, orgRoles, allowlist } = collaboration
  for (const user of [ada, bob, eve]) await consoleIdentity.recordUser(user)
  await orgRoles.seedOrgAdmins([ada.email])
  await orgRoles.claimSeed(ada)
  await identityLinks.link({ user: { teamId: 'T1', userId: 'U2' }, generation: 0, account: bob })
  await allowlist.add('C1', 'U2', 'admin')
  const logs: unknown[] = []
  const log = (...args: unknown[]) => void logs.push(args)
  const environments = environmentDeps(chat, config)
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
    channels: ['C1'],
    channelDefaults: config,
    offered: async () => ({ models: ['claude-a', 'gpt-a'], channels: [{ channelId: 'C1' }] }),
    environments: { ...environments, ...over(environments) },
    now: () => NOW,
    logger: { info: log, warn: log, error: log, debug: log } as unknown as Logger,
    links: identityLinks,
  } as unknown as ConsoleDeps)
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
  const state = async () => [
    await config.listEnvironments(),
    await config.getOrgDefaultEnvironment(),
  ]
  return { as, config, logs, state }
}

describe('environments API (AC1)', () => {
  it('an org admin saves one and makes it the default; everyone signed in reads it', async () => {
    const { as } = await setup()
    const admin = await as(ada)
    const [status, saved] = await admin(SAVE, fields)
    expect([status, saved]).toEqual([200, { status: 'saved', id: expect.any(String) }])
    expect(await admin(DEFAULT, { id: saved.id })).toEqual([200, { status: 'saved', id: saved.id }])
    const answer = {
      environments: [{ id: saved.id, ...fields, network: { level: 'none' }, orgDefault: true }],
      agents: {
        pi: [
          { provider: 'anthropic', models: ['claude-a'] },
          { provider: 'openai', models: ['gpt-a'] },
        ],
        'managed-agents': [{ provider: 'anthropic', models: ['claude-a'] }],
      },
      efforts: ['low', 'medium', 'high'],
    }
    expect(await admin(LIST)).toEqual([200, { ...answer, editable: true }])
    expect(await (await as(eve))(LIST)).toEqual([200, { ...answer, editable: false }])
  })

  it('follows the providers saved in the console, with no restart (#157)', async () => {
    const { as, config } = await setup()
    const admin = await as(ada)
    const [, { id }] = await admin(SAVE, fields)
    const off = { ...providers, access: { openai: { on: false } } }
    await config.saveProvider(off, { provider: 'openai', capMicro: undefined })
    const anthropic = [{ provider: 'anthropic', models: ['claude-a'] }]
    expect(await admin(LIST)).toMatchObject([
      200,
      {
        environments: [{ id, invalid: { field: 'provider', allowed: ['anthropic'] } }],
        agents: { pi: anthropic, 'managed-agents': anthropic },
      },
    ])
    expect(await admin(DEFAULT, { id })).toMatchObject([422, { error: 'not_allowed' }])
  })

  it('a saved one can be chosen for a channel by its admin', async () => {
    const { as, config } = await setup()
    const [, { id }] = await (await as(ada))(SAVE, fields)
    const save = await as(bob)
    expect((await save('PUT /api/channels', { channelId: 'C1', environmentId: id }))[0]).toBe(200)
    expect(await config.getChannelDefaults('C1')).toEqual({ channelId: 'C1', environmentId: id })
    expect(await save('GET /api/channels')).toMatchObject([
      200,
      {
        channels: [
          {
            allowed: { environments: [{ id, name: 'Web' }] },
            environment: { level: 'channel', id, name: 'Web', valid: true },
          },
        ],
      },
    ])
  })
})

describe('environments API refusals (AC3, AC4)', () => {
  it.each([
    ['claude', 'claude_subscription'],
    ['chatgpt', 'chatgpt_subscription'],
    ['codex', 'chatgpt_subscription'],
    ['unlisted', 'not_on_shared_use_list'],
    ['', 'invalid_field'],
    [42, 'invalid_field'],
  ] as const)(
    'names the reason for refusing provider %s only after authorization',
    async (provider, error) => {
      const { as, state } = await setup()
      const before = await state()
      const binding = { ...fields, provider }
      expect(await (await as(bob))(SAVE, binding)).toEqual([403, { error: 'org_admin_required' }])
      expect(await (await as(ada))(SAVE, binding)).toEqual([422, { error, field: 'provider' }])
      expect(await state()).toEqual(before)
    },
  )

  const variable = (name: string, value: string) => ({
    ...fields,
    name: 'Api',
    variables: [{ name, value }],
  })
  it.each<[string, unknown, [number, object]]>([
    [
      'a secret-looking name',
      variable('API_TOKEN', 'x'),
      [422, { error: 'secret', field: 'variables', variable: 'API_TOKEN', rule: 'name' }],
    ],
    [
      'a secret-looking value',
      variable('URL', SECRET),
      [422, { error: 'secret', field: 'variables', variable: 'URL', rule: 'value' }],
    ],
    [
      'a secret in the script',
      { ...fields, setupScript: `export X=${SECRET}` },
      [422, { error: 'secret', field: 'setupScript', rule: 'value' }],
    ],
    [
      'Managed Agents with OpenAI',
      { ...fields, agent: 'managed-agents' },
      [422, { error: 'not_allowed', field: 'provider', allowed: ['anthropic'] }],
    ],
    [
      'a provider that is off',
      { ...fields, provider: 'openrouter', model: 'or-off' },
      [422, { error: 'not_allowed', field: 'provider', allowed: ['anthropic', 'openai'] }],
    ],
    [
      'a model of another provider',
      { ...fields, model: 'claude-a' },
      [422, { error: 'not_allowed', field: 'model', allowed: ['gpt-a'] }],
    ],
    ['a taken name', { ...fields, name: 'taken' }, [409, { error: 'name_taken' }]],
    ['an unknown id', { ...fields, id: 'nope' }, [404, { error: 'unknown' }]],
    [
      'an invalid variable name',
      variable('1-A', 'x'),
      [422, { error: 'invalid_field', field: 'variables', index: 0 }],
    ],
    [
      'a refused domain',
      { ...fields, network: { level: 'allowlist', domains: ['github.com', 'https://x.io'] } },
      [422, { error: 'invalid_field', field: 'network', index: 1 }],
    ],
    ['a malformed body', '{', [422, { error: 'invalid_field' }]],
  ])('refuses %s, changing nothing', async (_, body, answer) => {
    const { as, config, logs, state } = await setup()
    await config.putEnvironment({ ...fields, id: 'e-1', name: 'Taken' } as never)
    const before = await state()
    const res = await (await as(ada))(SAVE, body)
    expect(res).toEqual(answer)
    expect(await state()).toEqual(before)
    expect(JSON.stringify([res, logs])).not.toContain(SECRET)
  })

  it('refuses an unknown or invalid default', async () => {
    const { as, config, state } = await setup()
    await config.putEnvironment({ ...fields, id: 'e-1', model: 'gone' } as never)
    const before = await state()
    const admin = await as(ada)
    expect(await admin(DEFAULT, { id: 'nope' })).toEqual([404, { error: 'unknown' }])
    expect(await admin(DEFAULT, '{')).toEqual([404, { error: 'unknown' }])
    expect(await admin(DEFAULT, { id: 'e-1' })).toEqual([
      422,
      { error: 'not_allowed', field: 'model', allowed: ['gpt-a'] },
    ])
    expect(await state()).toEqual(before)
  })
})

describe('environments API access', () => {
  const writes: [string, unknown][] = [
    [SAVE, { ...fields, name: 'Api' }],
    [DEFAULT, { id: 'e-1' }],
  ]

  async function withOne() {
    const started = await setup()
    await started.config.putEnvironment({ ...fields, id: 'e-1' } as never)
    return { ...started, before: await started.state() }
  }

  it('only an org admin writes', async () => {
    const { as, state, before } = await withOne()
    for (const who of [bob, eve])
      for (const [route, body] of writes)
        expect(await (await as(who))(route, { ...(body as object), actorId: ada.id })).toEqual([
          403,
          { error: 'org_admin_required' },
        ])
    expect(await state()).toEqual(before)
  })

  it('needs a session, and the console origin to write', async () => {
    const { as, state, before } = await withOne()
    const nobody = await as()
    const elsewhere = await as(ada, 'https://evil.example')
    expect(await nobody(LIST)).toEqual([401, { error: 'unauthorized' }])
    for (const [route, body] of writes) {
      expect(await nobody(route, body)).toEqual([401, { error: 'unauthorized' }])
      expect(await elsewhere(route, body)).toEqual([403, { error: 'forbidden' }])
    }
    expect(await state()).toEqual(before)
  })

  it('answers unavailable when the store fails', async () => {
    const down = () => Promise.reject(new Error('store down'))
    const { as, config } = await setup(({ store }) => ({
      store: { ...store, putEnvironment: down, setOrgDefaultEnvironment: down },
    }))
    await config.putEnvironment({ ...fields, id: 'e-1' } as never)
    for (const [route, body] of writes)
      expect(await (await as(ada))(route, body)).toEqual([503, { error: 'unavailable' }])
  })
})
