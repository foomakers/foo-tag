import { openSession } from '@learnn/collaboration'
import { createLogger, type StoragePorts } from '@learnn/shared'
import { InMemorySecrets } from '@learnn/shared/test-utils'
import { BOT_SCOPES } from '@learnn/slack'
import { createStoragePorts } from '@learnn/storage-dynamodb'
import { openTestTable, testEndpoint } from '@learnn/storage-dynamodb/test-utils'
import { openTestDb, sqlitePorts } from '@learnn/storage-sqlite'
import { describe, expect, it, onTestFinished, vi } from 'vitest'
import { createConsoleHandler } from '../console.js'

const URL_ = 'https://console.example'
const INGRESS = 'https://ingress.example/'
const SETUP = '/api/setup'
const SLACK = '/api/setup/slack'
const PROVIDERS = '/api/providers'
const ada = { id: 'g-1', email: 'ada@example.com', name: 'Ada' }
const bob = { id: 'g-2', email: 'bob@example.com', name: 'Bob' }
const signingSecret = '0123456789abcdef0123456789abcdef'
const tokens = { botToken: 'xoxb-sentinel-bot', signingSecret }
const provider = {
  id: 'openai',
  on: true,
  models: [{ id: 'gpt-x', inputLimit: 1000 }],
  capUsd: null,
  key: 'sk-sentinel-12347f2a',
}
/** A new installation: the console is configured, no chat client and no provider. */
const environment = {
  FOO_TAG_ORG_ADMINS: ada.email,
  CONSOLE_GOOGLE_CLIENT_ID: 'client-1',
  CONSOLE_GOOGLE_CLIENT_SECRET: 'google-secret',
  CONSOLE_COMPANY_DOMAIN: 'example.com',
  CONSOLE_URL: URL_,
}

interface Store {
  ports: StoragePorts
  dump: () => Promise<string>
}

async function sqlite(): Promise<Store> {
  const db = openTestDb()
  onTestFinished(() => void db.close())
  const dump = async () =>
    JSON.stringify(db.prepare(`SELECT * FROM config_items`).all()) +
    JSON.stringify(db.prepare(`SELECT name FROM sqlite_master`).all())
  return { ports: sqlitePorts(db), dump }
}

async function dynamo(): Promise<Store> {
  const t = await openTestTable()
  onTestFinished(() => t.drop())
  return { ports: createStoragePorts(t.table), dump: async () => JSON.stringify(await t.scan()) }
}

interface Options {
  open?: () => Promise<Store>
  keys?: InMemorySecrets | null
  over?: Record<string, string>
  ingressUrl?: string | undefined
}

/** The deployed handler: only the network and the secrets service are fakes. */
async function setup({ open = sqlite, keys, over = {}, ingressUrl = INGRESS }: Options = {}) {
  const { ports, dump } = await open()
  const secrets = keys ?? new InMemorySecrets()
  const lines: string[] = []
  const answers: string[] = []
  const slack = {
    body: { ok: true, user: 'footag', user_id: 'UBOT', bot_id: 'B1' } as object,
    scopes: BOT_SCOPES.join(','),
    calls: 0,
  }
  vi.stubGlobal('fetch', async (input: string | URL) => {
    if (!String(input).startsWith('https://slack.com/')) return new Response('{}')
    slack.calls += 1
    return Response.json(slack.body, { headers: { 'x-oauth-scopes': slack.scopes } })
  })
  onTestFinished(() => void vi.unstubAllGlobals())
  const handler = createConsoleHandler(
    {
      env: { ENV_PARAMETER: '/p/env', ...(ingressUrl && { INGRESS_URL: ingressUrl }) },
      secrets: { read: async () => JSON.stringify({ ...environment, ...over }) },
      openPorts: async () => ports,
    },
    {
      ...(keys !== null && { keys: secrets }),
      logger: createLogger('trace', { write: line => void lines.push(line) }),
    },
  )
  const { consoleIdentity, orgRoles } = ports.collaboration
  for (const user of [ada, bob]) await consoleIdentity.recordUser(user)
  await orgRoles.seedOrgAdmins([ada.email])
  await orgRoles.claimSeed(ada)
  const as = async (user?: { id: string }, origin = URL_) => {
    const session =
      user && (await openSession(consoleIdentity, user.id, { now: Date.now(), sessionHours: 8 }))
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
  return { as, ports, dump, secrets, lines, answers, slack }
}

const stores = [
  { name: 'SQLite', open: sqlite },
  ...(testEndpoint() ? [{ name: 'DynamoDB', open: dynamo }] : []),
]

describe.each(stores)('setup from a new installation ($name) (AC3, AC4)', ({ open }) => {
  it('resumes at the first missing step until both are connected', async () => {
    const { as, ports } = await setup({ open })
    const api = await as(ada)
    const [status, first] = await api('GET', SETUP)
    expect(status).toBe(200)
    expect(first).toEqual({
      slack: null,
      telegram: false,
      provider: null,
      next: 'slack',
      manifestUrl: expect.stringContaining('https://api.slack.com/apps?new_app=1'),
    })
    expect(new URL(first.manifestUrl).searchParams.get('manifest_json')).toContain(INGRESS)

    expect(await api('POST', SLACK, tokens)).toEqual([
      200,
      { status: 'saved', botName: 'footag', scopesVerified: true },
    ])
    expect(await ports.config.getWorkspace('slack')).toMatchObject({ botUserId: 'UBOT' })
    expect((await api('GET', SETUP))[1]).toMatchObject({
      slack: { source: 'console', botName: 'footag' },
      next: 'provider',
    })

    expect((await api('GET', '/api/channels'))[1]).toEqual({ channels: [], linkable: ['slack'] })

    expect((await api('POST', PROVIDERS, provider))[0]).toBe(200)
    expect((await api('GET', SETUP))[1]).toMatchObject({ provider: 'openai', next: null })
  })

  it('no token is in a response, a log line or the store, whatever the outcome', async () => {
    const { as, dump, lines, answers, slack, secrets } = await setup({ open })
    const api = await as(ada)
    await api('POST', SLACK, tokens)
    await api('POST', SLACK, { ...tokens, signingSecret: tokens.botToken })
    await api('POST', SLACK, { botToken: signingSecret, signingSecret, extra: tokens.botToken })
    slack.scopes = 'chat:write'
    await api('POST', SLACK, tokens)
    slack.body = { ok: false, error: 'invalid_auth' }
    await api('POST', SLACK, tokens)
    slack.body = { ok: true, user: 'footag', user_id: 'UBOT', bot_id: 'B1' }
    slack.scopes = BOT_SCOPES.join(',')
    secrets.failing = true
    await api('POST', SLACK, tokens)
    await api('GET', SETUP)
    expect(lines.join('')).toContain('console setting saved')
    expect(await dump()).toContain('slack/bot-token:1')
    for (const text of [answers.join('\n'), lines.join('\n'), await dump()]) {
      expect(text).not.toContain('sentinel')
      expect(text).not.toContain(signingSecret)
    }
  })
})

describe('setup is for org admins only (AC5)', () => {
  it.each([
    ['GET', SETUP, undefined],
    ['POST', SLACK, tokens],
  ] as const)('%s %s', async (...call) => {
    const { as, ports, secrets, slack } = await setup()
    expect(await (await as(bob))(...call)).toEqual([403, { error: 'org_admin_required' }])
    expect(await (await as())(...call)).toEqual([401, { error: 'unauthorized' }])
    expect([secrets.names, slack.calls]).toEqual([[], 0])
    expect(await ports.config.getWorkspace('slack')).toBeUndefined()
    expect((await (await as(ada))(...call))[0]).toBe(200)
  })

  it('refuses a save from another origin', async () => {
    const { as, secrets } = await setup()
    const foreign = await as(ada, 'https://evil.example')
    expect((await foreign('POST', SLACK, tokens))[0]).toBe(403)
    expect(secrets.names).toEqual([])
  })
})

describe('a refused Slack connection keeps the previous one (AC3)', () => {
  it('answers each reason', async () => {
    const { as, ports, slack, secrets } = await setup()
    const api = await as(ada)
    await api('POST', SLACK, tokens)
    const before = await ports.config.getWorkspace('slack')

    slack.scopes = BOT_SCOPES.filter(s => s !== 'files:write').join(',')
    expect(await api('POST', SLACK, tokens)).toEqual([
      422,
      { error: 'missing_scope', scopes: ['files:write'] },
    ])
    slack.body = { ok: false, error: 'invalid_auth' }
    expect(await api('POST', SLACK, tokens)).toEqual([422, { error: 'token_refused' }])
    slack.body = { ok: false, error: 'internal_error' }
    expect(await api('POST', SLACK, tokens)).toEqual([422, { error: 'slack_unreachable' }])
    expect(await api('POST', SLACK, { ...tokens, signingSecret: 'short' })).toEqual([
      400,
      { error: 'invalid', field: 'signingSecret' },
    ])
    slack.body = { ok: true, user: 'footag', user_id: 'UBOT', bot_id: 'B1' }
    slack.scopes = BOT_SCOPES.join(',')
    secrets.failing = true
    expect(await api('POST', SLACK, tokens)).toEqual([503, { error: 'unavailable' }])
    expect(await ports.config.getWorkspace('slack')).toEqual(before)
  })
})

describe('setup around the environment (AC4)', () => {
  const slackEnv = {
    SLACK_BOT_TOKEN: 'xoxb-1',
    SLACK_APP_TOKEN: 'xapp-1',
    SLACK_SIGNING_SECRET: 'sign',
    SLACK_BOT_USER_ID: 'UENV',
    SLACK_BOT_NAME: 'env',
  }

  it('is complete on an installation configured by the environment', async () => {
    const over = { ...slackEnv, ANTHROPIC_API_KEY: 'sk-1', ANTHROPIC_MODEL: 'claude-x' }
    const { as } = await setup({ over })
    expect((await (await as(ada))('GET', SETUP))[1]).toMatchObject({
      slack: { source: 'environment', botName: 'env' },
      provider: 'anthropic',
      next: null,
    })
  })

  it('has the chat step complete with Telegram only', async () => {
    const over = {
      TELEGRAM_BOT_TOKEN: '1:t',
      TELEGRAM_BOT_USER_ID: '1',
      TELEGRAM_BOT_NAME: 'foo_tag_bot',
    }
    const { as } = await setup({ over })
    expect((await (await as(ada))('GET', SETUP))[1]).toMatchObject({
      telegram: true,
      next: 'provider',
    })
  })

  it('is unavailable without a path for keys or without the ingress address', async () => {
    for (const options of [{ keys: null }, { ingressUrl: '' }]) {
      const { as } = await setup(options)
      const api = await as(ada)
      expect(await api('GET', SETUP)).toEqual([503, { error: 'unavailable' }])
      expect(await api('POST', SLACK, tokens)).toEqual([503, { error: 'unavailable' }])
      expect((await api('GET', '/api/session'))[0]).toBe(200)
    }
  })
})
