import { openSession } from '@learnn/collaboration'
import { appKey, FakeGitHubApp } from '@learnn/connectors/test-utils'
import { createLogger, type StoragePorts } from '@learnn/shared'
import { InMemorySecrets } from '@learnn/shared/test-utils'
import { createStoragePorts } from '@learnn/storage-dynamodb'
import { openTestTable, testEndpoint } from '@learnn/storage-dynamodb/test-utils'
import { openTestDb, sqlitePorts } from '@learnn/storage-sqlite'
import { describe, expect, it, onTestFinished, vi } from 'vitest'
import { createConsoleHandler } from '../console.js'

const URL_ = 'https://console.example'
const ROUTE = '/api/github-app'
const ada = { id: 'g-1', email: 'ada@example.com', name: 'Ada' }
const bob = { id: 'g-2', email: 'bob@example.com', name: 'Bob' }
const eve = { id: 'g-3', email: 'eve@example.com', name: 'Eve' }
const consoleKey = appKey()
const nextKey = appKey()
const envKey = appKey()
const pair = { appId: '81042', privateKey: consoleKey.privateKey }
const environment = {
  SLACK_BOT_TOKEN: 'xoxb-1',
  SLACK_APP_TOKEN: 'xapp-1',
  SLACK_SIGNING_SECRET: 'sign',
  SLACK_BOT_USER_ID: 'UBOT',
  SLACK_BOT_NAME: 'tag',
  ANTHROPIC_API_KEY: 'sk-ant',
  ANTHROPIC_MODEL: 'claude-x',
  FOO_TAG_CHANNELS: JSON.stringify([
    { channelId: 'C1', repo: 'officina-demo/catalogo' },
    { channelId: 'C2', repo: 'officina-demo/pagamenti' },
  ]),
  GITHUB_APP_ID: '81016',
  GITHUB_APP_PRIVATE_KEY: envKey.privateKey.replaceAll('\n', '\\n'),
  FOO_TAG_ORG_ADMINS: ada.email,
  CONSOLE_GOOGLE_CLIENT_ID: 'client-1',
  CONSOLE_GOOGLE_CLIENT_SECRET: 'google-secret',
  CONSOLE_COMPANY_DOMAIN: 'example.com',
  CONSOLE_URL: URL_,
}

interface Store {
  ports: StoragePorts
  /** Everything the store holds. */
  dump: () => Promise<string>
}

async function sqlite(): Promise<Store> {
  const db = openTestDb()
  onTestFinished(() => void db.close())
  const dump = async () =>
    (db.prepare(`SELECT name FROM sqlite_master WHERE type = 'table'`).all() as { name: string }[])
      .map(({ name }) => JSON.stringify(db.prepare(`SELECT * FROM "${name}"`).all()))
      .join('\n')
  return { ports: sqlitePorts(db), dump }
}

async function dynamo(): Promise<Store> {
  const t = await openTestTable()
  onTestFinished(() => t.drop())
  return { ports: createStoragePorts(t.table), dump: async () => JSON.stringify(await t.scan()) }
}

/** The deployed handler: Ada is org admin, Bob channel admin of C1, Eve a member. */
async function setup(open: () => Promise<Store> = sqlite, env: object = environment, keys = true) {
  const { ports, dump } = await open()
  const secrets = new InMemorySecrets()
  const lines: string[] = []
  const github = new FakeGitHubApp([
    {
      id: '81042',
      name: 'Atlante Demo',
      slug: 'atlante-demo',
      keys: { console: consoleKey, next: nextKey },
    },
    { id: '81016', name: 'Levante Demo', slug: 'levante-demo', keys: { env: envKey } },
  ])
  vi.stubGlobal('fetch', github.fetch)
  onTestFinished(() => void vi.unstubAllGlobals())
  const handler = createConsoleHandler(
    {
      env: { ENV_PARAMETER: '/p/env' },
      secrets: { read: async () => JSON.stringify(env) },
      openPorts: async () => ports,
    },
    {
      ...(keys && { keys: secrets }),
      logger: createLogger('trace', { write: line => void lines.push(line) }),
    },
  )
  const { consoleIdentity, orgRoles, identityLinks, allowlist } = ports.collaboration
  for (const user of [ada, bob, eve]) await consoleIdentity.recordUser(user)
  await orgRoles.seedOrgAdmins([ada.email])
  await orgRoles.claimSeed(ada)
  await identityLinks.link({ user: { teamId: 'T1', userId: 'U2' }, generation: 0, account: bob })
  await allowlist.add('C1', 'U2', 'admin')
  const answers: string[] = []
  const as = async (user?: { id: string }, origin = URL_) => {
    const session =
      user && (await openSession(consoleIdentity, user.id, { now: Date.now(), sessionHours: 8 }))
    return async (method: 'GET' | 'POST' | 'DELETE' | 'PUT', body?: unknown, rawPath = ROUTE) => {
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
  return { as, ports, dump, secrets, lines, answers, github }
}

describe('authorization (AC1)', () => {
  it.each([
    ['GET', undefined],
    ['POST', pair],
    ['DELETE', undefined],
  ] as const)('%s is for org admins only, and says nothing else', async (...call) => {
    const { as, ports, secrets, github } = await setup()
    const refused = [403, { error: 'org_admin_required' }]
    expect(await (await as(eve))(...call)).toEqual(refused)
    expect(await (await as(bob))(...call)).toEqual(refused)
    expect(await (await as())(...call)).toEqual([401, { error: 'unauthorized' }])
    expect([secrets.names, github.calls]).toEqual([[], []])
    expect(await ports.config.getGitHubApp()).toBeUndefined()
    expect((await (await as(ada))(...call))[0]).toBe(200)
  })

  it('refuses a change from another origin', async () => {
    const { as, ports } = await setup()
    await (
      await as(ada)
    )('POST', pair)
    const saved = await ports.config.getGitHubApp()
    const foreign = await as(ada, 'https://evil.example')
    expect((await foreign('POST', { ...pair, privateKey: nextKey.privateKey }))[0]).toBe(403)
    expect((await foreign('DELETE'))[0]).toBe(403)
    expect(await ports.config.getGitHubApp()).toEqual(saved)
  })
})

describe('configuration (AC1, AC2, AC5)', () => {
  it('shows environment, then console, then environment again', async () => {
    const { as } = await setup()
    const api = await as(ada)
    const env = { source: 'environment', appId: '81016' }
    expect(await api('GET')).toEqual([200, expect.objectContaining(env)])
    expect(await api('POST', pair)).toEqual([200, { status: 'saved' }])
    expect(await api('GET')).toEqual([
      200,
      expect.objectContaining({ source: 'console', appId: '81042', environmentAppId: '81016' }),
    ])
    expect(await api('DELETE')).toEqual([200, { status: 'removed' }])
    expect(await api('GET')).toEqual([200, expect.objectContaining(env)])
  })

  it('shows the access of each bound repository, and again after an installation (AC3)', async () => {
    const { as, github } = await setup()
    const api = await as(ada)
    github.repositories['officina-demo/catalogo'] = 'installed'
    await api('POST', pair)
    const access = async () => (await api('GET'))[1]
    expect(await access()).toMatchObject({
      name: 'Atlante Demo',
      installUrl: 'https://github.com/apps/atlante-demo/installations/new',
      repositories: [
        { repo: 'officina-demo/catalogo', status: 'verified' },
        { repo: 'officina-demo/pagamenti', status: 'blocked', cause: 'not-installed' },
      ],
    })
    github.repositories['officina-demo/pagamenti'] = 'installed'
    expect((await access()).repositories.map((r: { status: string }) => r.status)).toEqual([
      'verified',
      'verified',
    ])
  })

  it('allows a channel only the repositories the saved App reaches', async () => {
    const { as, github } = await setup()
    const api = await as(ada)
    github.repositories['officina-demo/ricerca'] = 'installed'
    await api('POST', pair)
    github.calls.length = 0
    const allow = (repo: string) =>
      api('PUT', { channelId: 'C1', repos: ['officina-demo/catalogo', repo] }, '/api/channels')
    const refused = await allow('officina-demo/altro')
    expect(refused[0]).toBe(422)
    expect(JSON.stringify(refused[1])).toContain('/apps/atlante-demo/installations/new')
    expect((await allow('officina-demo/ricerca'))[0]).toBe(200)
  })

  it('shows no source when neither has an App', async () => {
    const { GITHUB_APP_ID, GITHUB_APP_PRIVATE_KEY, ...legacy } = environment
    expect(GITHUB_APP_ID && GITHUB_APP_PRIVATE_KEY).toBeTruthy()
    const { as } = await setup(sqlite, legacy)
    expect(await (await as(ada))('GET')).toEqual([200, expect.objectContaining({ source: null })])
  })

  it('answers each refusal with its reason', async () => {
    const { as, github, secrets, ports } = await setup()
    const api = await as(ada)
    await api('POST', pair)
    const saved = await ports.config.getGitHubApp()
    expect(await api('POST', { ...pair, appId: 'x' })).toEqual([
      400,
      { error: 'invalid', field: 'appId' },
    ])
    const mismatched = { ...pair, privateKey: envKey.privateKey }
    expect(await api('POST', mismatched)).toEqual([422, { error: 'key_refused' }])
    github.network = 'down'
    expect(await api('POST', pair)).toEqual([422, { error: 'key_unreachable' }])
    github.network = 'up'
    secrets.failing = true
    expect(await api('POST', pair)).toEqual([503, { error: 'unavailable' }])
    expect(await ports.config.getGitHubApp()).toEqual(saved)
  })

  it('answers 503 when the stack has no keys path', async () => {
    const { as } = await setup(sqlite, environment, false)
    expect((await (await as(ada))('GET'))[0]).toBe(503)
  })
})

const stores = [
  { name: 'SQLite', open: sqlite },
  ...(testEndpoint() ? [{ name: 'DynamoDB', open: dynamo }] : []),
]

describe.each(stores)('no key material leaves the secrets service ($name)', ({ open }) => {
  it('is in no response, log line or store item, whatever the outcome', async () => {
    const { as, dump, lines, answers, github, secrets, ports } = await setup(open)
    const api = await as(ada)
    github.repositories['officina-demo/catalogo'] = 'installed'
    await api('POST', pair)
    await api('GET')
    expect(github.calls.some(c => c.startsWith('POST'))).toBe(true)
    await api('POST', { ...pair, privateKey: nextKey.privateKey })
    await api('POST', { ...pair, privateKey: envKey.privateKey })
    await api('POST', { ...pair, appId: consoleKey.privateKey })
    await api('POST', { ...pair, [consoleKey.privateKey]: 1 })
    github.network = 'down'
    await api('POST', pair)
    github.network = 'up'
    secrets.failing = true
    await api('POST', pair)
    await api('GET')
    await api('DELETE')
    secrets.failing = false
    expect(await ports.config.getGitHubApp()).toBeUndefined()
    expect(lines.join('')).toContain('console setting saved')
    const outputs = [answers.join('\n'), lines.join('\n'), await dump()].join('\n')
    for (const { privateKey } of [consoleKey, nextKey, envKey])
      for (const line of privateKey.split('\n').slice(1, -2)) expect(outputs).not.toContain(line)
    expect(outputs).not.toMatch(/PRIVATE KEY|ghs_|eyJ/)
  })
})
