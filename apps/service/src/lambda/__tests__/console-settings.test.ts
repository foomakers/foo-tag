import { openSession } from '@learnn/collaboration'
import { FakeMcpServer } from '@learnn/connectors/test-utils'
import { anthropicTurn, openGoRun } from '@learnn/execution/test-utils'
import { createBudget, sandboxPlanner } from '@learnn/session'
import {
  createLogger,
  dayKey,
  loadConfig,
  monthKey,
  type SecretStore,
  type StoragePorts,
} from '@learnn/shared'
import { InMemorySecrets } from '@learnn/shared/test-utils'
import { createStoragePorts } from '@learnn/storage-dynamodb'
import { openTestTable, testEndpoint } from '@learnn/storage-dynamodb/test-utils'
import { openTestDb, sqlitePorts } from '@learnn/storage-sqlite'
import { describe, expect, it, onTestFinished, vi } from 'vitest'
import { openCodeGoRoute } from '../../provider-access.js'
import { modelSettingsFor } from '../../sandbox-wiring.js'
import { createConsoleHandler } from '../console.js'

const URL_ = 'https://console.example'
const MCP = 'https://mcp.example.com/mcp'
const ada = { id: 'g-1', email: 'ada@example.com', name: 'Ada' }
const bob = { id: 'g-2', email: 'bob@example.com', name: 'Bob' }
const KEY = 'sk-sentinel-12347f2a'
const ENV_KEY = 'sk-environment-sentinel'
const environment = {
  SLACK_BOT_TOKEN: 'xoxb-1',
  SLACK_APP_TOKEN: 'xapp-1',
  SLACK_SIGNING_SECRET: 'sign',
  SLACK_BOT_USER_ID: 'UBOT',
  SLACK_BOT_NAME: 'tag',
  ANTHROPIC_API_KEY: ENV_KEY,
  ANTHROPIC_MODEL: 'claude-x',
  FOO_TAG_CHANNELS: JSON.stringify([{ channelId: 'C1', connectors: ['env'] }, { channelId: 'C2' }]),
  FOO_TAG_CONNECTORS: JSON.stringify([
    { id: 'env', url: MCP, keyRef: 'ENV_MCP_KEY', readTools: ['get'] },
  ]),
  ENV_MCP_KEY: 'mcp-environment-sentinel',
  FOO_TAG_ORG_ADMINS: ada.email,
  CONSOLE_GOOGLE_CLIENT_ID: 'client-1',
  CONSOLE_GOOGLE_CLIENT_SECRET: 'google-secret',
  CONSOLE_COMPANY_DOMAIN: 'example.com',
  CONSOLE_URL: URL_,
}
const openai = {
  id: 'openai',
  on: true,
  models: [{ id: 'gpt-x', inputLimit: 1000 }],
  capUsd: 150,
  key: KEY,
}
const crm = { id: 'crm', url: MCP, on: true, tools: [], channels: ['C2'], key: KEY }
const PROVIDERS = '/api/providers'
const CONNECTORS = '/api/connectors'
const SUBSCRIPTIONS = '/api/subscriptions'
const go = { id: 'opencode-go' as const, on: true, models: ['minimax-m3'] }
const withKey = { ...go, key: KEY }

interface Store {
  ports: StoragePorts
  /** Everything the store holds. */
  dump: () => Promise<string>
}

async function sqlite(failRotation = false): Promise<Store> {
  const db = openTestDb()
  onTestFinished(() => void db.close())
  const ports = sqlitePorts(db)
  if (failRotation)
    db.exec(`CREATE TRIGGER fail_rotation BEFORE UPDATE ON config_items WHEN NEW.kind = 'subscription'
             BEGIN SELECT RAISE(ABORT, 'store unavailable'); END`)
  const dump = async () =>
    (db.prepare(`SELECT name FROM sqlite_master WHERE type = 'table'`).all() as { name: string }[])
      .map(({ name }) => JSON.stringify(db.prepare(`SELECT * FROM "${name}"`).all()))
      .join('\n')
  return { ports, dump }
}

async function dynamo(): Promise<Store> {
  const t = await openTestTable()
  onTestFinished(() => t.drop())
  return {
    ports: createStoragePorts(t.table),
    dump: async () => JSON.stringify(await t.scan()),
  }
}

/** The deployed handler: only the network and the secrets service are fakes. */
async function setup(
  open: () => Promise<Store> = sqlite,
  keys?: SecretStore | null,
  openCodeGoTransport?: typeof fetch,
) {
  const { ports, dump } = await open()
  const secrets = new InMemorySecrets()
  const lines: string[] = []
  const mcp = new FakeMcpServer({ tools: [{ name: 'get' }, { name: 'put' }] })
  const network = { provider: 200, calls: 0 }
  vi.stubGlobal('fetch', async (input: string | URL, init: RequestInit) => {
    network.calls++
    return String(input) === MCP
      ? mcp.fetch(input, init)
      : new Response(KEY, { status: network.provider })
  })
  onTestFinished(() => void vi.unstubAllGlobals())
  const logger = createLogger('trace', { write: line => void lines.push(line) })
  const handler = createConsoleHandler(
    {
      env: { ENV_PARAMETER: '/p/env' },
      secrets: { read: async () => JSON.stringify(environment) },
      openPorts: async () => ports,
    },
    {
      ...(keys !== null && { keys: keys ?? secrets }),
      ...(openCodeGoTransport && { openCodeGoTransport }),
      logger,
    },
  )
  const { consoleIdentity, orgRoles } = ports.collaboration
  for (const user of [ada, bob]) await consoleIdentity.recordUser(user)
  await orgRoles.seedOrgAdmins([ada.email])
  await orgRoles.claimSeed(ada)
  const answers: string[] = []
  const as = async (user?: { id: string }, origin = URL_) => {
    const now = Date.now()
    const session = user && (await openSession(consoleIdentity, user.id, { now, sessionHours: 8 }))
    return async (method: 'GET' | 'POST' | 'PUT', rawPath: string, body?: unknown) => {
      const res = await handler({
        rawPath,
        rawQueryString: '',
        headers: { origin },
        ...(session && { cookies: [`__Host-footag_session=${session.token}`] }),
        requestContext: { http: { method } },
        ...(body !== undefined && { body: JSON.stringify(body) }),
      })
      answers.push(JSON.stringify(res))
      return [res.statusCode, JSON.parse(res.body ?? 'null')]
    }
  }
  return { as, ports, dump, secrets, logger, lines, answers, network, mcp }
}

describe('authorization (AC4)', () => {
  const calls = [
    ['GET', PROVIDERS, undefined],
    ['POST', PROVIDERS, openai],
    ['GET', CONNECTORS, undefined],
    ['POST', CONNECTORS, crm],
  ] as const

  it.each(calls)('%s %s is for org admins only', async (...call) => {
    const { as, ports, secrets, mcp } = await setup()
    expect(await (await as(bob))(...call)).toEqual([403, { error: 'org_admin_required' }])
    expect(await (await as())(...call)).toEqual([401, { error: 'unauthorized' }])
    expect([secrets.names, mcp.requests]).toEqual([[], []])
    expect((await ports.config.getProviderSettings())?.access).toBeUndefined()
    expect(await ports.config.getConnector('crm')).toBeUndefined()
    expect((await (await as(ada))(...call))[0]).toBe(200)
  })

  it('refuses a save from another origin', async () => {
    const { as, secrets } = await setup()
    const foreign = await as(ada, 'https://evil.example')
    expect((await foreign('POST', PROVIDERS, openai))[0]).toBe(403)
    expect((await foreign('POST', CONNECTORS, crm))[0]).toBe(403)
    expect(secrets.names).toEqual([])
  })
})

describe('providers', () => {
  it('lists environment and saved providers, and the subscription as read-only', async () => {
    const { as } = await setup()
    const api = await as(ada)
    expect(await api('POST', PROVIDERS, openai)).toEqual([200, { status: 'saved' }])
    const [status, body] = await api('GET', PROVIDERS)
    expect(status).toBe(200)
    expect(body).toMatchObject({
      defaultModel: 'claude-x',
      providers: [
        { id: 'anthropic', key: { source: 'environment' }, on: true, capUsd: null },
        { id: 'openai', key: { source: 'console', hint: '7f2a' }, on: true, capUsd: 150 },
        { id: 'openrouter', key: null, on: false },
      ],
      subscriptions: ['opencode-go'],
    })
    expect(await api('POST', PROVIDERS, { ...openai, id: 'opencode-go' })).toEqual([
      400,
      { error: 'invalid', field: 'id' },
    ])
  })

  it.each([
    [401, 'key_refused'],
    [500, 'key_unreachable'],
  ])('answers a key check of HTTP %i with %s and keeps the previous key', async (code, error) => {
    const { as, network } = await setup()
    const api = await as(ada)
    await api('POST', PROVIDERS, openai)
    network.provider = code
    const change = { ...openai, key: 'sk-another-0000' }
    expect(await api('POST', PROVIDERS, change)).toEqual([422, { error }])
    const [, { providers }] = await api('GET', PROVIDERS)
    expect(providers[1].key).toEqual({ source: 'console', hint: '7f2a' })
  })

  it('says when the default model moved and when a key is missing', async () => {
    const { as } = await setup()
    const api = await as(ada)
    const keyless = { ...openai, key: undefined }
    expect(await api('POST', PROVIDERS, keyless)).toEqual([422, { error: 'key_required' }])
    await api('POST', PROVIDERS, openai)
    const off = { id: 'anthropic', on: false, models: [{ id: 'claude-x' }], capUsd: null }
    expect(await api('POST', PROVIDERS, off)).toEqual([
      200,
      { status: 'saved', defaultModel: 'gpt-x' },
    ])
  })
})

describe('OpenCode Go subscription (#170)', () => {
  async function boundGo(transport: typeof fetch) {
    const model = go.models[0]!
    const ctx = await setup(sqlite, undefined, transport)
    const { as, ports, secrets, logger } = ctx
    expect((await (await as(bob))('POST', SUBSCRIPTIONS, withKey))[0]).toBe(403)
    const api = await as(ada)
    expect((await api('POST', SUBSCRIPTIONS, withKey))[0]).toBe(200)
    expect((await api('GET', PROVIDERS))[1].subscription.key.hint).toBe('7f2a')
    const binding = { agent: 'pi', provider: go.id, model }
    const [code, { id }] = await api('PUT', '/api/environments', { name: 'Go', ...binding })
    expect(code).toBe(200)
    expect((await api('PUT', '/api/environments/default', { id }))[0]).toBe(200)
    const planner = sandboxPlanner({
      ...modelSettingsFor(ports, loadConfig({ ...environment, DB_PATH: ':memory:' }), transport),
      environments: ports.config,
      agents: () => ['pi'],
      legacy: () => 'managed-agents',
    })
    const thread = { teamId: 'T1', channelId: 'C1', threadTs: '1.0' }
    const plan = await planner.plan(thread)
    expect(plan).toMatchObject({
      ok: true,
      provider: 'docker-pi',
      snapshot: { environmentId: id, ...binding },
    })
    if (!plan.ok || !plan.snapshot) throw new Error('missing pi plan')

    const store = ports.session
    await store.setLimit('day', 0)
    await store.setTariff(model, { inputMicroPerToken: 1, outputMicroPerToken: 1 })
    const budget = createBudget({ store, logger })
    const audit = ports.execution.modelAudit
    const access = openCodeGoRoute(ports.config, secrets, transport)
    const { snapshot } = plan
    const open = () => openGoRun(snapshot, access, budget, audit)
    return { ...ctx, api, plan, open, replan: () => planner.plan(thread) }
  }

  // Offline fixture only. Live provider verification remains deferred.
  it.each([401, 429, 502])(
    'keeps the sentinel on the host from save through a pi run and HTTP %i',
    async status => {
      const requests: Request[] = []
      const model = go.models[0]!
      const transport: typeof fetch = async (url, init) => {
        const request = new Request(url, init)
        requests.push(request)
        if (request.method === 'GET') return Response.json({ usage: {} })
        if (requests.length === 2) return anthropicTurn(model, { text: `fixture-reply ${KEY}` })
        if (status === 502) throw new Error(KEY)
        return new Response(KEY, { status, statusText: KEY, headers: { detail: KEY } })
      }
      const { api, plan, open, replan, ports, network, dump, lines, answers } =
        await boundGo(transport)
      const { lease, command, send, revoke } = await open()
      const [socket, token, selected, config] = command.slice(command.indexOf('--') + 1)
      expect([socket, token, selected]).toEqual(['/run/model-proxy.sock', lease.token, model])
      expect(JSON.parse(config!)).toMatchObject({
        provider: go.id,
        config: { api: 'anthropic-messages', models: [{ id: model }] },
      })
      const messages = [{ role: 'user', content: 'private-prompt' }]
      const body = { model, messages, max_tokens: 64, stream: true }
      const denied = await send(body, 'invalid')
      const success = await send(body, token)
      const failure = await send(body, token)
      revoke()
      const revoked = await send(body, token)
      const empty = { status: 403, statusText: '', headers: [], text: '' }
      expect(denied).toEqual(empty)
      expect(success).toMatchObject({
        status: 200,
        text: expect.stringContaining('fixture-reply [redacted]'),
      })
      expect(failure).toEqual({ ...empty, status })
      expect(revoked).toEqual(empty)
      expect((await api('POST', SUBSCRIPTIONS, { ...go, on: false }))[0]).toBe(200)
      expect(await replan()).toMatchObject({
        ok: false,
        refusal: { field: 'provider' },
      })
      await expect(open()).rejects.toThrow(/^model route unavailable$/)

      const base = 'https://opencode.ai/inference/go/v1'
      expect(requests.map(r => r.url)).toEqual([
        `${base}/usage`,
        `${base}/messages`,
        `${base}/messages`,
      ])
      expect(requests[0]!.headers.get('authorization')).toBe(`Bearer ${KEY}`)
      const session = requests[1]!.headers.get('x-opencode-session')
      expect(session).toBeTruthy()
      for (const request of requests.slice(1)) {
        expect(request.headers.get('x-api-key')).toBe(KEY)
        expect(request.headers.get('x-opencode-session')).toBe(session)
        expect(await request.json()).toEqual(body)
      }
      expect(network.calls).toBe(0)
      const rows = await ports.execution.modelAudit.rows()
      expect(rows.map(row => row.outcome)).toEqual([
        'rejected-capability',
        'forward',
        'forward',
        'rejected-capability',
      ])
      const store = ports.session
      const now = new Date()
      expect(await store.providerMonths(monthKey(now))).toEqual([
        { provider: go.id, used: 0, inputTokens: 10, outputTokens: 5 },
      ])
      expect(await store.ledger(dayKey(now))).toMatchObject({
        available: true,
        value: {
          limits: { day: 0 },
          blocks: [],
          usage: [
            { scope: 'run', used: 0 },
            { scope: 'job', used: 0 },
            { scope: 'day', used: 0 },
          ],
        },
      })
      const stored = await dump()
      expect(stored).toContain('7f2a')
      expect(lines.join('')).toContain('console setting saved')
      expect(stored).not.toMatch(/private-prompt|fixture-reply/)
      for (const visible of [answers, lines, stored, rows, plan, lease, command, success, session])
        expect(JSON.stringify(visible)).not.toMatch(/sentinel/)
    },
  )

  async function enabled(open = sqlite) {
    const probe = { calls: [] as string[], status: 200 }
    const ctx = await setup(open, undefined, async (url, init) => {
      probe.calls.push(`${init?.method} ${url}`)
      return Response.json({ usage: {} }, { status: probe.status })
    })
    const api = await ctx.as(ada)
    const save = (body: unknown) => api('POST', SUBSCRIPTIONS, body)
    return { ...ctx, api, save, probe }
  }

  it('requires a signed-in org admin and the console origin before checking a key', async () => {
    const { as, probe, secrets, ports } = await enabled()
    const save = ['POST', SUBSCRIPTIONS, withKey] as const
    expect(await (await as())(...save)).toEqual([401, { error: 'unauthorized' }])
    expect(await (await as(bob))(...save)).toEqual([403, { error: 'org_admin_required' }])
    expect(await (await as(ada, 'https://evil.example'))(...save)).toEqual([
      403,
      { error: 'forbidden' },
    ])
    expect(probe.calls).toEqual([])
    expect(secrets.names).toEqual([])
    expect(await ports.config.getSubscription(go.id)).toBeUndefined()
  })

  it('stays unavailable by default and names disallowed subscriptions without a probe', async () => {
    const { as, secrets, ports, network } = await setup()
    const api = await as(ada)
    const [, view] = await api('GET', PROVIDERS)
    expect(view.subscriptions).toEqual([go.id])
    expect(view).not.toHaveProperty('subscription')
    expect(await api('POST', SUBSCRIPTIONS, withKey)).toEqual([503, { error: 'unavailable' }])
    for (const [change, error] of [
      [{ id: 'claude' }, 'claude_subscription'],
      [{ id: 'chatgpt' }, 'chatgpt_subscription'],
      [{ id: 'unknown' }, 'not_on_shared_use_list'],
      [{ key: 'sk-ant-oat-fixture' }, 'claude_subscription'],
    ] as const)
      expect(await api('POST', SUBSCRIPTIONS, { ...withKey, ...change })).toEqual([422, { error }])
    expect(network.calls).toBe(0)
    expect(secrets.names).toEqual([])
    expect(await ports.config.getSubscription(go.id)).toBeUndefined()
  })

  it('requires a first key and rejects invalid settings before any probe or write', async () => {
    const { save, probe, secrets, ports } = await enabled()
    expect(await save(go)).toEqual([422, { error: 'key_required' }])
    for (const change of [
      { on: 'false' },
      { capUsd: 1 },
      { models: [] },
      { models: [' '] },
      { models: ['glm', ' glm '] },
      { models: [`prefix-${KEY}`] },
      { key: 'tiny' },
    ])
      expect(await save({ ...withKey, ...change })).toMatchObject([400, { error: 'invalid' }])
    expect(probe.calls).toEqual([])
    expect(secrets.names).toEqual([])
    expect(await ports.config.getSubscription(go.id)).toBeUndefined()
  })

  it('checks once, saves a version at zero cost and returns only the hint beside API providers', async () => {
    const { api, save, probe, secrets, ports, lines } = await enabled()
    const [, before] = await api('GET', PROVIDERS)
    expect(before.subscription).toEqual({ id: go.id, on: false, models: [], key: null })
    expect(await save(withKey)).toEqual([200, { status: 'saved' }])
    expect(probe.calls).toEqual(['GET https://opencode.ai/inference/go/v1/usage'])
    expect(await ports.config.getSubscription(go.id)).toEqual({
      ...go,
      keyRef: 'provider/opencode-go:1',
      keyHint: '7f2a',
    })
    expect(await ports.session.getTariff('minimax-m3', go.id)).toEqual({
      inputMicroPerToken: 0,
      outputMicroPerToken: 0,
    })
    secrets.failing = true
    expect(await api('GET', PROVIDERS)).toEqual([
      200,
      {
        ...before,
        subscription: { ...go, key: { source: 'console', hint: '7f2a' } },
      },
    ])
    const log = lines.find(line => line.includes('console setting saved'))
    expect(JSON.parse(log!)).toMatchObject({
      actor: ada.id,
      fields: expect.arrayContaining(['key', 'on', 'models']),
    })
    expect(log).not.toMatch(/sentinel|minimax-m3|7f2a/)
  })

  it.each([
    [401, 'key_refused'],
    [503, 'key_unreachable'],
  ])('keeps the old version on probe HTTP %i', async (status, error) => {
    const { save, probe, ports, secrets } = await enabled()
    await save(withKey)
    const before = await ports.config.getSubscription(go.id)
    probe.status = status
    expect(await save({ ...go, key: 'replacement' })).toEqual([422, { error }])
    expect(secrets.names).toEqual(['provider/opencode-go'])
    expect(await ports.config.getSubscription(go.id)).toEqual(before)
  })

  it('keeps the active version and prices if either store fails during rotation', async () => {
    const { save, secrets, ports } = await enabled(() => sqlite(true))
    await save(withKey)
    const before = await ports.config.getSubscription(go.id)
    const rotate = () => save({ ...go, key: 'replacement', models: ['other'] })
    secrets.failing = true
    expect(await rotate()).toEqual([503, { error: 'unavailable' }])
    secrets.failing = false
    expect(await rotate()).toEqual([503, { error: 'unavailable' }])
    expect(secrets.names).toHaveLength(2)
    expect(await ports.config.getSubscription(go.id)).toEqual(before)
    expect(await ports.session.getTariff('other', go.id)).toBeUndefined()
  })

  it('offers Go only to pi and invalidates the binding immediately on keyless disable', async () => {
    const { api, save, probe, secrets, ports } = await enabled()
    const path = '/api/environments'
    const binding = { name: 'Go', agent: 'pi', provider: go.id, model: 'minimax-m3' }
    await save(withKey)
    expect(await api('PUT', path, { ...binding, agent: 'managed-agents' })).toMatchObject([
      422,
      { field: 'provider' },
    ])
    expect(await api('PUT', path, { ...binding, model: 'other' })).toMatchObject([
      422,
      { field: 'model' },
    ])
    expect(await api('PUT', path, binding)).toMatchObject([200, { status: 'saved' }])
    expect((await api('GET', path))[1].agents.pi).toContainEqual({
      provider: go.id,
      models: go.models,
    })
    expect((await api('GET', '/api/channels'))[1].channels[0].allowed.models).toEqual(['claude-x'])
    secrets.failing = true
    expect(await save({ ...go, on: false })).toEqual([200, { status: 'saved' }])
    expect(probe.calls).toHaveLength(1)
    expect(await ports.config.getSubscription(go.id)).toMatchObject({
      on: false,
      keyRef: 'provider/opencode-go:1',
    })
    expect((await api('GET', path))[1].environments).toMatchObject([
      { invalid: { field: 'provider' } },
    ])
  })
})

describe('Connectors', () => {
  it('shows tools and channels of a saved Connector together', async () => {
    const { as } = await setup()
    const api = await as(ada)
    expect(await api('POST', CONNECTORS, crm)).toEqual([200, { status: 'saved' }])
    const tools = [
      { name: 'get', read: true, enabled: true },
      { name: 'put', read: false, enabled: false },
    ]
    const change = { id: 'crm', on: true, tools, channels: ['C1', 'C2'] }
    expect(await api('POST', CONNECTORS, change)).toEqual([200, { status: 'saved' }])
    const [, body] = await api('GET', CONNECTORS)
    expect(body.channels).toEqual(['C1', 'C2'])
    const saved = body.connectors.find((c: { id: string }) => c.id === 'crm')
    expect(saved).toMatchObject({ tools, channels: ['C1', 'C2'], key: { hint: '7f2a' } })
  })

  it('shows the environment Connectors before any worker started', async () => {
    const { as } = await setup()
    const [, { connectors }] = await (await as(ada))('GET', CONNECTORS)
    const env = connectors.find((c: { id: string }) => c.id === 'env')
    expect(env).toMatchObject({ on: true, channels: ['C1'], key: { source: 'environment' } })
  })

  it('answers a refused key and an invalid field with the reason', async () => {
    const { as, mcp } = await setup()
    const api = await as(ada)
    expect(await api('POST', CONNECTORS, { ...crm, url: 'http://mcp.example.com' })).toEqual([
      400,
      { error: 'invalid', field: 'url' },
    ])
    mcp.options.override = { initialize: () => new Response(KEY, { status: 401 }) }
    expect(await api('POST', CONNECTORS, crm)).toEqual([422, { error: 'key_refused' }])
  })
})

describe('Canali offers what the two pages saved (#158)', () => {
  it('lists the allowed models and the Connectors of each channel, with no restart', async () => {
    const { as } = await setup()
    const api = await as(ada)
    const offered = async () => {
      const [, { channels }] = await api('GET', '/api/channels')
      return channels.map((c: { allowed: { models: string[]; connectors: string[] } }) => [
        c.allowed.models,
        c.allowed.connectors,
      ])
    }
    expect(await offered()).toEqual([
      [['claude-x'], ['env']],
      [['claude-x'], []],
    ])
    await api('POST', PROVIDERS, openai)
    await api('POST', CONNECTORS, crm)
    expect(await offered()).toEqual([
      [['claude-x', 'gpt-x'], ['env']],
      [['claude-x', 'gpt-x'], ['crm']],
    ])
    await api('POST', PROVIDERS, { ...openai, key: undefined, on: false })
    await api('POST', CONNECTORS, { ...crm, url: undefined, key: undefined, on: false })
    expect(await offered()).toEqual([
      [['claude-x'], ['env']],
      [['claude-x'], []],
    ])
  })
})

describe('failures', () => {
  it('answers 503 and keeps the previous key when the secrets service fails', async () => {
    const { as, secrets, ports } = await setup()
    const api = await as(ada)
    await api('POST', PROVIDERS, openai)
    const before = await ports.config.getProviderSettings()
    secrets.failing = true
    const change = { ...openai, key: 'sk-another-0000' }
    expect(await api('POST', PROVIDERS, change)).toEqual([503, { error: 'unavailable' }])
    expect((await api('POST', CONNECTORS, crm))[0]).toBe(503)
    expect(await ports.config.getProviderSettings()).toEqual(before)
    expect(await ports.config.getConnector('crm')).toBeUndefined()
  })

  it('answers 503 on both pages when the stack has no keys path', async () => {
    const { as } = await setup(sqlite, null)
    const api = await as(ada)
    expect((await api('GET', PROVIDERS))[0]).toBe(503)
    expect((await api('GET', CONNECTORS))[0]).toBe(503)
    expect((await api('GET', '/api/session'))[0]).toBe(200)
  })
})

const stores = [
  { name: 'SQLite', open: sqlite },
  ...(testEndpoint() ? [{ name: 'DynamoDB', open: dynamo }] : []),
]

describe.each(stores)('no key value leaves the secrets service ($name) (AC1)', ({ open }) => {
  it('is in no response, log line or store item, whatever the outcome', async () => {
    const { as, dump, lines, answers, network, mcp, secrets } = await setup(open)
    const api = await as(ada)
    await api('POST', PROVIDERS, openai)
    await api('POST', CONNECTORS, crm)
    await api('POST', PROVIDERS, { ...openai, models: [{ id: KEY, inputLimit: 1 }] })
    await api('POST', CONNECTORS, { ...crm, id: 'other', url: `${MCP}/${KEY}` })
    network.provider = 401
    await api('POST', PROVIDERS, openai)
    mcp.options.override = { initialize: () => new Response(KEY, { status: 500 }) }
    await api('POST', CONNECTORS, { ...crm, url: undefined })
    network.provider = 200
    secrets.failing = true
    await api('POST', PROVIDERS, openai)
    await api('GET', PROVIDERS)
    await api('GET', CONNECTORS)
    expect(lines.join('')).toContain('console setting saved')
    expect(await dump()).toContain('7f2a')
    for (const text of [answers.join('\n'), lines.join('\n'), await dump()])
      expect(text).not.toMatch(/sentinel/)
  })
})
