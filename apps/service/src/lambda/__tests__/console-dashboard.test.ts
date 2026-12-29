import { openSession } from '@learnn/collaboration'
import { dashboardSchema, type StoragePorts } from '@learnn/shared'
import { InMemorySecrets } from '@learnn/shared/test-utils'
import { createStoragePorts } from '@learnn/storage-dynamodb'
import { openTestTable, testEndpoint } from '@learnn/storage-dynamodb/test-utils'
import { openSqliteStorage } from '@learnn/storage-sqlite'
import { describe, expect, it, onTestFinished } from 'vitest'
import { createConsoleHandler } from '../console.js'

const ada = { id: 'g-1', email: 'ada@example.com', name: 'Ada' }
const bob = { id: 'g-2', email: 'bob@example.com', name: 'Bob' }
const eve = { id: 'g-3', email: 'eve@example.com', name: 'Eve' }
const parameter = {
  SLACK_BOT_TOKEN: 'xoxb-1',
  SLACK_APP_TOKEN: 'xapp-1',
  SLACK_SIGNING_SECRET: 'sign',
  SLACK_BOT_USER_ID: 'UBOT',
  SLACK_BOT_NAME: 'tag',
  ANTHROPIC_API_KEY: 'sk-1',
  ANTHROPIC_MODEL: 'claude-x',
  FOO_TAG_CHANNEL_ID: 'C1',
  FOO_TAG_REPO: 'o/r',
  FOO_TAG_ALLOWLIST: 'U2',
  FOO_TAG_ADMINS: 'U2',
  CONSOLE_GOOGLE_CLIENT_ID: 'client-1',
  CONSOLE_GOOGLE_CLIENT_SECRET: 'secret-1',
  CONSOLE_COMPANY_DOMAIN: 'example.com',
  CONSOLE_URL: 'https://console.example',
  SANDBOX_PROVIDER: 'docker-pi',
}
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

/** Ada is org admin; Bob is U2 on Slack; Eve is not linked. Bob's thread runs, U9's waits. */
async function setup(
  ports: StoragePorts,
  over: Record<string, string | undefined> = {},
  keys?: InMemorySecrets,
) {
  const { consoleIdentity, orgRoles, identityLinks, inputs } = ports.collaboration
  for (const user of [ada, bob, eve]) await consoleIdentity.recordUser(user)
  await orgRoles.seedOrgAdmins([ada.email])
  await orgRoles.claimSeed(ada)
  await identityLinks.link({ user: { teamId: 'T1', userId: 'U2' }, generation: 0, account: bob })
  const eventTs = `${Math.floor(Date.now() / 1000)}.000100`
  const input = { teamId: 'T1', channelId: 'C1', text: 'secret', eventTs }
  const mine = { ...input, threadTs: '1.0', eventId: 'E1', authorId: 'U2' }
  await inputs.register(mine)
  await inputs.lease(mine)
  await inputs.consume(mine)
  await inputs.register({ ...input, threadTs: '2.0', eventId: 'E2', authorId: 'U9' })
  const probed: string[] = []
  const tokens: (string | null)[] = []
  const api = createConsoleHandler(
    {
      env: { ENV_PARAMETER: '/p/env' },
      secrets: { read: async () => JSON.stringify({ ...parameter, ...over }) },
      openPorts: async () => ports,
    },
    {
      keys,
      fetch: async (url, init) => {
        probed.push(String(url))
        tokens.push(new Headers(init?.headers).get('authorization'))
        return Response.json({ ok: true })
      },
    },
  )
  const get = async (user?: { id: string }, query = '', method = 'GET') => {
    const session = { now: Date.now(), sessionHours: 8 }
    const token = user && (await openSession(consoleIdentity, user.id, session)).token
    const res = await api({
      rawPath: '/api/dashboard',
      rawQueryString: query,
      headers: { origin: parameter.CONSOLE_URL, 'x-role': 'org-admin' },
      ...(token && { cookies: [`__Host-footag_session=${token}`] }),
      requestContext: { http: { method } },
      body: JSON.stringify({ role: 'org-admin', userId: ada.id }),
    })
    return { status: res.statusCode, body: JSON.parse(res.body ?? 'null') }
  }
  const threads = async (user: { id: string }, query?: string) => {
    const { body } = await get(user, query)
    return body.work.threads.value.map((t: { threadTs: string }) => t.threadTs).sort()
  }
  return { get, threads, probed, tokens }
}

describe.each(adapters)('dashboard API on %s (AC1, AC2)', (_, skip, open) => {
  it.skipIf(skip)('answers the dashboard of the signed-in user', async () => {
    const { get, probed } = await setup(await open())
    const { status, body } = await get(bob)
    expect(status).toBe(200)
    expect(dashboardSchema.parse(body)).toEqual(body)
    expect(body).toEqual({
      status: { state: 'operational', clients: ['Slack'], down: [] },
      work: {
        scope: 'own',
        threads: {
          available: true,
          value: [
            {
              channelId: 'C1',
              threadTs: '1.0',
              platform: 'Slack',
              repo: 'o/r',
              sandbox: 'docker-pi',
              state: 'running',
              lastActivityAt: expect.any(String),
            },
          ],
        },
      },
      costs: {
        available: true,
        value: {
          month: expect.stringMatching(/^\d{4}-\d\d$/),
          providers: [{ provider: 'anthropic', usedUsd: 0 }],
        },
      },
      alerts: { available: true, value: [] },
    })
    expect(JSON.stringify(body)).not.toMatch(/secret|xoxb|sk-1|U2|U9/)
    expect(probed).toEqual(['https://slack.com/api/auth.test'])
  })

  it.skipIf(skip)('takes the role from the session, whatever the request claims', async () => {
    const { threads } = await setup(await open())
    expect(await threads(ada)).toEqual(['1.0', '2.0'])
    const forged = 'role=org-admin&userId=g-1&chatUser=U9'
    expect(await threads(bob, forged)).toEqual(['1.0'])
    expect(await threads(eve, forged)).toEqual([])
  })
})

describe('dashboard API', () => {
  it('needs a session and answers GET only', async () => {
    const { get } = await setup(openSqliteStorage().ports)
    expect(await get()).toEqual({ status: 401, body: { error: 'unauthorized' } })
    expect((await get(ada, '', 'POST')).status).toBe(404)
  })

  it('names the sandbox of the environment of each thread, not of the channel', async () => {
    const { ports } = openSqliteStorage()
    const { get } = await setup(ports)
    const sandbox = async () => (await get(bob)).body.work.threads.value[0].sandbox
    expect(await sandbox()).toBe('docker-pi') // As configured: no environment yet.
    const item = { name: 'Claude', provider: 'anthropic', model: 'claude-x' } as const
    await ports.config.putEnvironment({
      ...{ ...item, id: 'e1', agent: 'managed-agents', setupScript: '', variables: [] },
    })
    const thread = { teamId: 'T1', channelId: 'C1', threadTs: '1.0' }
    await ports.collaboration.threadSettings.setThreadSettings(thread, { environmentId: 'e1' })
    expect(await sandbox()).toBe('managed-agents')
  })

  it('works without a sandbox configured', async () => {
    const { get } = await setup(openSqliteStorage().ports, { SANDBOX_PROVIDER: undefined })
    const { status, body } = await get(bob)
    expect(status).toBe(200)
    expect(body.work.threads.value[0]).not.toHaveProperty('sandbox')
  })

  it('lists the providers the console saved, read on every request (#157)', async () => {
    const { ports } = openSqliteStorage()
    const { get } = await setup(ports)
    const listed = async () =>
      (await get(bob)).body.costs.value.providers.map((p: { provider: string }) => p.provider)
    expect(await listed()).toEqual(['anthropic'])
    await ports.config.putProviderSettings({
      models: [{ id: 'gpt-saved', provider: 'openai', inputLimit: 1000 }],
      defaultModel: 'gpt-saved',
      access: {
        anthropic: { on: false },
        openai: {
          on: true,
          keyRef: await new InMemorySecrets().put('provider/openai', 'k'),
          keyHint: 'abcd',
        },
      },
    })
    expect(await listed()).toEqual(['openai'])
  })

  it('checks the Slack the console saved, never the environment token (#174)', async () => {
    const { ports } = openSqliteStorage()
    const keys = new InMemorySecrets()
    const { get, tokens } = await setup(ports, {}, keys)
    await ports.config.putWorkspace({
      client: 'slack',
      botUserId: 'UNEW',
      botName: 'new',
      access: {
        botTokenRef: await keys.put('slack/bot-token', 'xoxb-new'),
        signingSecretRef: await keys.put('slack/signing-secret', 'new-signing'),
      },
    })
    const operational = { state: 'operational', clients: ['Slack'], down: [] }
    expect((await get(bob)).body.status).toEqual(operational)
    expect(tokens).toEqual(['Bearer xoxb-new'])
  })

  it('shows a saved Slack whose token cannot be read as down (#174)', async () => {
    const { ports } = openSqliteStorage()
    const keys = new InMemorySecrets()
    const { get, probed } = await setup(ports, {}, keys)
    await ports.config.putWorkspace({
      client: 'slack',
      botUserId: 'UNEW',
      botName: 'new',
      access: { botTokenRef: 'slack/bot-token:9', signingSecretRef: 'slack/signing-secret:9' },
    })
    const down = { state: 'degraded', clients: ['Slack'], down: ['Slack'] }
    expect((await get(bob)).body.status).toEqual(down)
    keys.failing = true
    expect((await get(bob)).body.status).toEqual(down)
    expect(probed).toEqual([])
  })
})
