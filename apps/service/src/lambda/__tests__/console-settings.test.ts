import { openSession } from '@learnn/collaboration'
import { FakeMcpServer } from '@learnn/connectors/test-utils'
import { createLogger, type SecretStore, type StoragePorts } from '@learnn/shared'
import { InMemorySecrets } from '@learnn/shared/test-utils'
import { createStoragePorts } from '@learnn/storage-dynamodb'
import { openTestTable, testEndpoint } from '@learnn/storage-dynamodb/test-utils'
import { openTestDb, sqlitePorts } from '@learnn/storage-sqlite'
import { describe, expect, it, onTestFinished, vi } from 'vitest'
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

interface Store {
  ports: StoragePorts
  /** Everything the store holds. */
  dump: () => Promise<string>
}

async function sqlite(): Promise<Store> {
  const db = openTestDb()
  onTestFinished(() => void db.close())
  const ports = sqlitePorts(db)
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
async function setup(open: () => Promise<Store> = sqlite, keys?: SecretStore | null) {
  const { ports, dump } = await open()
  const secrets = new InMemorySecrets()
  const lines: string[] = []
  const mcp = new FakeMcpServer({ tools: [{ name: 'get' }, { name: 'put' }] })
  const network = { provider: 200 }
  vi.stubGlobal('fetch', async (input: string | URL, init: RequestInit) =>
    String(input) === MCP
      ? mcp.fetch(input, init)
      : new Response(KEY, { status: network.provider }),
  )
  onTestFinished(() => void vi.unstubAllGlobals())
  const handler = createConsoleHandler(
    {
      env: { ENV_PARAMETER: '/p/env' },
      secrets: { read: async () => JSON.stringify(environment) },
      openPorts: async () => ports,
    },
    {
      ...(keys !== null && { keys: keys ?? secrets }),
      logger: createLogger('trace', { write: line => void lines.push(line) }),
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
    return async (method: 'GET' | 'POST', rawPath: string, body?: unknown) => {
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
  return { as, ports, dump, secrets, lines, answers, network, mcp }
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
