import { describe, expect, it } from 'vitest'
import type { SQSEvent } from 'aws-lambda'
import { issueTuneLink, openSession } from '@learnn/collaboration'
import { plainText, seedBindings, type Logger, type ProviderSettings } from '@learnn/shared'
import { FakeConversationPublisher, makeTestConfig } from '@learnn/shared/test-utils'
import { recordingProgress } from '@learnn/slack/test-utils'
import { openSqliteStorage } from '@learnn/storage-sqlite'
import { routeChat } from '../../chat.js'
import { compose } from '../../compose.js'
import { environmentDeps } from '../../environments.js'
import { repositoriesReader } from '../../repositories.js'
import { tuneScopes } from '../../tune-scope.js'
import { createConsoleApi, type ConsoleDeps } from '../console.js'
import type { QueueEnvelope } from '../queue.js'
import { createWorker } from '../worker.js'

const URL_ = 'https://console.example'
const VIEW = '/api/tune/view'
const SAVE = '/api/tune/save'
const START = 1_800_000_000_000
const link = { signingKey: 'k'.repeat(32), consoleUrl: URL_, ttlMs: 600_000 }
const providers: ProviderSettings = {
  models: [
    { id: 'claude-a', provider: 'anthropic', effort: true },
    { id: 'claude-b', provider: 'anthropic' },
    { id: 'gpt-off', provider: 'openai', inputLimit: 1000 },
  ],
  defaultModel: 'claude-a',
}
const connectors = ['crm', 'linear', 'other'].map(id => ({
  id,
  url: 'https://mcp.example.com/mcp',
  keyRef: 'KEY',
  readTools: ['get'],
}))
const chat = makeTestConfig({
  link,
  providers,
  connectors,
  channels: [{ channelId: 'C1', allowlist: ['U1'], admins: [], connectors: ['crm', 'linear'] }],
})
const ada = { id: 'g-1', email: 'ada@example.com', name: 'Ada' }
const eve = { id: 'g-2', email: 'eve@example.com', name: 'Eve' }
const who = { teamId: 'T1', userId: 'U1', channelId: 'C1', threadTs: '1.0' }
const refused = [403, { error: 'refused' }]
const allowed = {
  models: ['claude-a', 'claude-b'],
  efforts: ['low', 'medium', 'high'],
  connectors: ['crm', 'linear'],
  withoutEffort: ['claude-b'],
  environments: [],
}
const defaults = { model: null, effort: null, connectors: null, environmentId: null }

async function setup({ linked = true, over = {} as Partial<ConsoleDeps> } = {}) {
  const { ports } = openSqliteStorage()
  const { consoleIdentity, identityLinks, allowlist, threadSettings } = ports.collaboration
  for (const connector of connectors) await ports.config.putConnector(connector)
  await seedBindings(ports.config, chat.channels)
  const clock = { now: START }
  const now = () => clock.now
  const sent: QueueEnvelope[] = []
  const logs: unknown[] = []
  const log = (...args: unknown[]) => void logs.push(args)
  for (const user of [ada, eve]) await consoleIdentity.recordUser(user)
  await allowlist.add('C1', 'U1', 'allowlist')
  if (linked)
    await identityLinks.link({ user: { teamId: 'T1', userId: 'U1' }, generation: 0, account: ada })
  const api = createConsoleApi({
    config: {
      googleClientId: 'client-1',
      googleClientSecret: 'secret-1',
      companyDomain: 'example.com',
      url: URL_,
      sessionHours: 8,
    },
    store: consoleIdentity,
    allowlist,
    repositories: repositoriesReader(chat, ports.config),
    google: { exchangeCode: () => Promise.reject(new Error('unused')) },
    now,
    logger: { info: log, warn: log, error: log, debug: log } as unknown as Logger,
    links: identityLinks,
    link,
    queue: { send: async envelope => void sent.push(envelope) },
    threads: threadSettings,
    channelDefaults: ports.config,
    tuneScope: tuneScopes(chat, ports.config),
    environments: environmentDeps(chat, ports.config),
    ...over,
  } as ConsoleDeps)
  const token =
    (await issueTuneLink({ store: identityLinks, config: link, now }, who))?.split('#')[1] ?? ''
  const post = async (
    path: string,
    body: unknown = { token },
    { as = ada as typeof ada | null, origin = URL_ } = {},
  ) => {
    const session =
      as && (await openSession(consoleIdentity, as.id, { now: START, sessionHours: 8 }))
    const res = await api({
      rawPath: path,
      rawQueryString: '',
      headers: { origin },
      ...(session && { cookies: [`__Host-footag_session=${session.token}`] }),
      requestContext: { http: { method: 'POST' } },
      body: JSON.stringify(body),
    })
    return [res.statusCode, JSON.parse(res.body ?? 'null')]
  }
  return { ports, post, token, sent, logs, clock, allowlist, threadSettings }
}

it('shows what a sandbox fixed and refuses to change it, sending nothing', async () => {
  const s = await setup()
  const lock = { environmentId: 'e1', model: 'm-locked', effort: 'high' } as const
  await s.threadSettings.lockSandbox(who, { agent: 'managed-agents', ...lock })
  const locked = {
    ...{ agent: 'managed-agents', environment: 'e1', model: 'm-locked', effort: 'high' },
  }
  const [, view] = await s.post(VIEW)
  expect(view.locked).toEqual(locked)
  const refused = await s.post(SAVE, { token: s.token, values: defaults })
  expect(refused).toEqual([422, { error: 'sandbox_locked', locked }])
  expect(s.sent).toEqual([])
})

describe('console API: Tune view (AC2)', () => {
  it('gives the effective settings, their level, the defaults and what is allowed', async () => {
    const { post, threadSettings } = await setup()
    await threadSettings.setThreadSettings(who, { effort: 'high', connectors: ['crm'] })
    expect(await post(VIEW)).toEqual([
      200,
      {
        settings: {
          model: { value: 'claude-a', level: 'org' },
          effort: { value: 'high', level: 'thread' },
          connectors: { value: ['crm'], level: 'thread' },
        },
        defaults: {
          model: { value: 'claude-a', level: 'org' },
          effort: { level: 'org' },
          connectors: { value: ['crm', 'linear'], level: 'channel' },
        },
        allowed,
      },
    ])
  })
})

describe('console API: Tune save (AC3)', () => {
  it('queues an allowed save once, in the order of its thread, and changes nothing itself', async () => {
    const { post, sent, token, threadSettings } = await setup()
    const values = { ...defaults, model: 'claude-b', effort: 'low', connectors: ['linear'] }
    expect(await post(SAVE, { token, values })).toEqual([200, { status: 'sent' }])
    expect(sent).toEqual([
      {
        message: {
          kind: 'tune',
          save: { id: expect.any(String), token, accountId: 'g-1', acceptedAt: START, values },
        },
        groupId: 'T1:C1:1.0',
        deduplicationId: expect.stringMatching(/^tune-.+/),
      },
    ])
    expect(await threadSettings.getThreadSettings(who)).toEqual({})
  })

  it.each([
    ['a model not allowed', { ...defaults, model: 'gpt-off' }],
    ['a Connector of another channel', { ...defaults, connectors: ['other'] }],
    ['no values', undefined],
  ])('refuses %s with the allowed values', async (_, values) => {
    const { post, sent, token } = await setup()
    expect(await post(SAVE, { token, values })).toEqual([422, { error: 'invalid_value', allowed }])
    expect(sent).toEqual([])
  })

  it('reaches the thread through the worker: applied, noted, shown on the next open', async () => {
    const { ports, post, sent, token, clock } = await setup()
    const publisher = new FakeConversationPublisher()
    const slack = { publisher, progress: recordingProgress().progress }
    const logger = { info() {}, warn() {}, error() {}, debug() {} } as unknown as Logger
    const client = routeChat({ slack })
    const core = await compose(chat, logger, client, {
      storage: () => ({ ports, dataDir: '/tmp' }),
      recovery: false,
      connectorKey: () => undefined,
      runtime: () => ({
        skills: { runnable: [], errors: [] },
        executor: { run: async () => ({ status: 'failed', output: '', reason: 'open_failed' }) },
      }),
    })
    await ports.config.putEnvironment({
      id: 'e-1',
      name: 'Web',
      agent: 'pi',
      provider: 'anthropic',
      model: 'claude-a',
      setupScript: '',
      variables: [],
    })
    await post(SAVE, { token, values: { ...defaults, model: 'claude-b', environmentId: 'e-1' } })
    clock.now = START + link.ttlMs // The queue may be slower than the link.
    const worker = createWorker({ ...core, rawEvents: ports.slack.rawEvents, chat: client })
    const event = { Records: sent.map(s => ({ body: JSON.stringify(s.message) })) }
    await worker(event as SQSEvent, { getRemainingTimeInMillis: () => 600_000 })
    expect(publisher.replies.map(r => plainText(r.text))).toEqual([
      expect.stringMatching(/^@U1 .*\n.*→ `claude-b`\nEnvironment: .*→ `Web`$/),
    ])
    clock.now = START
    expect(await post(VIEW)).toMatchObject([
      200,
      {
        settings: {
          model: { value: 'claude-b', level: 'thread' },
          environment: { level: 'thread', id: 'e-1', name: 'Web', valid: true },
        },
      },
    ])
  })
})

describe('console API: Tune access (AC4)', () => {
  const save = (token: string) => ({ token, values: { ...defaults, model: 'claude-b' } })

  it('needs a session and the console origin', async () => {
    const { post, sent, token } = await setup()
    for (const path of [VIEW, SAVE]) {
      expect(await post(path, save(token), { as: null })).toEqual([401, { error: 'unauthorized' }])
      expect(await post(path, save(token), { origin: 'https://evil.example' })).toEqual([
        403,
        { error: 'forbidden' },
      ])
    }
    expect(sent).toEqual([])
  })

  it('answers every refusal the same way, whatever the body says of thread and account', async () => {
    const { post, sent, token, clock, allowlist } = await setup()
    const claims = { accountId: ada.id, channelId: 'C1', threadTs: '1.0' }
    for (const path of [VIEW, SAVE]) {
      expect(await post(path, { ...save(token), ...claims }, { as: eve })).toEqual(refused)
      expect(await post(path, { ...save(`${token}x`), ...claims })).toEqual(refused)
      expect(await post(path, claims)).toEqual(refused)
      expect(await post(path, null)).toEqual(refused)
    }
    clock.now = START + link.ttlMs
    for (const path of [VIEW, SAVE]) expect(await post(path, save(token))).toEqual(refused)
    clock.now = START
    await allowlist.remove('C1', 'U1', 'allowlist')
    for (const path of [VIEW, SAVE]) expect(await post(path, save(token))).toEqual(refused)
    expect(sent).toEqual([])
  })

  it('sends an unlinked requester to the account link', async () => {
    const { post, sent, token } = await setup({ linked: false })
    for (const path of [VIEW, SAVE])
      expect(await post(path, save(token))).toEqual([
        409,
        {
          error: 'link_required',
          linkUrl: expect.stringMatching(/^https:\/\/console\.example\/link#ftl1\./),
        },
      ])
    expect(sent).toEqual([])
  })

  it('is unavailable without a queue or a signing key, or when the store fails', async () => {
    const unavailable = [503, { error: 'unavailable' }]
    const threads = {
      getThreadSettings: () => Promise.reject(new Error('store down')),
      setThreadSettings: async () => {},
    }
    for (const over of [{ queue: undefined }, { link: undefined }, { threads }])
      expect(await (await setup({ over })).post(VIEW)).toEqual(unavailable)
  })

  it('never logs the token', async () => {
    const send = () => Promise.reject(new Error('queue down'))
    const { post, token, logs } = await setup({ over: { queue: { send } } })
    expect((await post(SAVE, save(token)))[0]).toBe(503)
    expect((await post(VIEW, save(`${token}x`)))[0]).toBe(403)
    expect(logs).not.toEqual([])
    expect(JSON.stringify(logs)).not.toContain(token)
  })
})

describe('console API: the repository of a thread (AC6)', () => {
  const allow = async (s: Awaited<ReturnType<typeof setup>>) =>
    s.ports.config.putChannelDefaults({
      ...{ channelId: 'C1', repos: ['org/web', 'org/api'], defaultRepo: 'org/web' },
    })

  it('is shown with the allowed ones and the default', async () => {
    const s = await setup()
    await allow(s)
    const [status, body] = await s.post(VIEW)
    expect([status, body.repository]).toEqual([
      200,
      { value: null, defaultRepo: 'org/web', allowed: ['org/web', 'org/api'], locked: false },
    ])
  })

  it('refuses a locked thread and an unreachable repository, sending nothing', async () => {
    const s = await setup({ over: { repositoryCheck: async () => ({ problem: 'unavailable' }) } })
    await allow(s)
    const save = (repo: string) => s.post(SAVE, { token: s.token, values: { ...defaults, repo } })
    expect(await save('org/api')).toEqual([
      ...[422, { error: 'repository_refused', repo: 'org/api', problem: 'unavailable' }],
    ])
    await s.threadSettings.lockRepository(who, 'org/web')
    expect(await save('org/api')).toEqual([422, { error: 'repository_locked', repo: 'org/web' }])
    expect(s.sent).toEqual([])
  })
})
