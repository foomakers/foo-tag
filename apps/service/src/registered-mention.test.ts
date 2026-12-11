import { AsyncLocalStorage } from 'node:async_hooks'
import { createRequire } from 'node:module'
import { afterAll, beforeAll, beforeEach, expect, it, vi } from 'vitest'
import { makeTestConfig, openTestDb } from '@learnn/shared/test-utils'
import { SqliteInputStore } from '@learnn/collaboration'
import { recordingLogger, scriptCoordinator } from '@learnn/session/test-utils'

const db = openTestDb()
const config = makeTestConfig()
const bound = config.channel.channelId
const body = { team_id: 'T1', event_id: 'Ev1' }
const topLevel = {
  channel: bound,
  user: 'U_HUMAN',
  text: '<@U_BOT> hello',
  ts: '10.1',
}
const mention = { ...topLevel, thread_ts: '9.1' }
const eyes = { channel: bound, name: 'eyes', timestamp: mention.ts }

function rows(channel: string, envelope = body) {
  const values = [envelope.team_id, channel, envelope.event_id]
  const count = (table: 'raw_events' | 'inputs') =>
    db
      .prepare(`SELECT count(*) FROM ${table} WHERE team_id=? AND channel_id=? AND event_id=?`)
      .pluck()
      .get(...values)
  return { raw: count('raw_events'), inputs: count('inputs') }
}

const delivery = new AsyncLocalStorage<typeof body>()
const add = vi.fn(async (reaction: typeof eyes) => {
  const envelope = delivery.getStore()
  if (!envelope) throw new Error('Reaction outside a Bolt delivery')
  return rows(reaction.channel, envelope)
})
const { logger, records } = recordingLogger()
const answer = scriptCoordinator({
  verdict: { verdict: 'answerable', confidence: 'high' },
  answer: 'Hello',
})
const complete = vi.fn((prompt: string) => answer.complete(prompt))
const post = vi.fn(async () => ({ ts: '10.2' }))
type Handler = (args: { event: Record<string, string>; body: typeof body }) => Promise<void>
const getIssue = vi.fn(async () => ({
  ok: true,
  value: { number: 12, title: 'Connector fixture', state: 'open', labels: [], url: 'u12' },
}))
const handlers = new Map<string, Handler>()

beforeAll(async () => {
  const require = createRequire(import.meta.url)
  const bolt = createRequire(require.resolve('@learnn/slack')).resolve('@slack/bolt')
  vi.doMock(bolt, () => ({
    LogLevel: { INFO: 'info' },
    App: class {
      client = { reactions: { add }, chat: { postMessage: post } }
      event(type: string, handler: Handler) {
        handlers.set(type, handler)
      }
      async start() {}
    },
  }))
  vi.doMock('@learnn/shared', async original => ({
    ...(await original<typeof import('@learnn/shared')>()),
    createLogger: () => logger,
    loadConfig: () => config,
    openDb: () => db,
  }))
  vi.doMock('@learnn/slack', () => import('../../../packages/slack/src/index.js'))
  vi.doMock('@learnn/session', async () => ({
    ...(await import('../../../packages/session/src/index.js')),
    RealAnthropicClient: class {
      complete = complete
    },
  }))
  vi.doMock('@learnn/connectors', async original => ({
    ...(await original<typeof import('@learnn/connectors')>()),
    RestGitHubBacklogApi: class {
      getIssue = getIssue
    },
  }))
  await import('./main.js')
})

beforeEach(() => {
  db.exec('DELETE FROM raw_events; DELETE FROM inputs')
  vi.clearAllMocks()
  records.length = 0
})
afterAll(() => db.close())

async function send(event: Record<string, string>, envelope = body) {
  const handler = handlers.get('app_mention')
  if (!handler) throw new Error('Missing app_mention handler')
  await delivery.run(envelope, () => handler({ event, body: envelope }))
}

function deliver(overrides: Record<string, string> = {}, envelope = body) {
  return send({ ...mention, ...overrides }, envelope)
}

it('A3-unbound persists the unbound mention and acknowledges only the later bound mention', async () => {
  await deliver({ channel: 'C_OTHER', ts: '10.0' })
  await deliver()
  expect(rows('C_OTHER')).toEqual({ raw: 1, inputs: 0 })
  expect(rows(bound)).toEqual({ raw: 1, inputs: 1 })
  expect(post.mock.calls).toEqual([
    [expect.objectContaining({ channel: bound, thread_ts: mention.thread_ts })],
  ])
  expect(add.mock.calls).toEqual([[eyes]])
})

it('A3-registered suppresses a fresh raw envelope for an already registered input', async () => {
  new SqliteInputStore(db).register({
    teamId: body.team_id,
    channelId: bound,
    eventId: body.event_id,
    threadTs: mention.thread_ts,
    text: mention.text,
  })
  await deliver()
  expect(rows(bound)).toEqual({ raw: 1, inputs: 1 })
  expect(post).not.toHaveBeenCalled()
  expect(add).not.toHaveBeenCalled()
})

it('A3-order has both rows for this key when Slack receives the reaction', async () => {
  await deliver()
  expect(add.mock.calls).toEqual([[eyes]])
  expect(await add.mock.results[0]!.value).toEqual({ raw: 1, inputs: 1 })
})

it('A3-bound persists, registers and reacts to the original message once', async () => {
  await deliver()
  expect(rows(bound)).toEqual({ raw: 1, inputs: 1 })
  expect(add.mock.calls).toEqual([[eyes]])
  expect(post).toHaveBeenCalledOnce()
})

it('A3-retry preserves the first registration and adds no second reaction or reply', async () => {
  await deliver()
  await deliver()
  expect(rows(bound)).toEqual({ raw: 1, inputs: 1 })
  expect(add.mock.calls).toEqual([[eyes]])
  expect(post).toHaveBeenCalledOnce()
})

it('A3-raw-replay keeps a persisted raw delivery silent even without an input row', async () => {
  const { SqliteRawEventStore } = await import('@learnn/slack')
  new SqliteRawEventStore(db).persist({
    teamId: body.team_id,
    channelId: bound,
    eventId: body.event_id,
    userId: mention.user,
    text: mention.text,
    ts: mention.ts,
    threadTs: mention.thread_ts,
  })
  await deliver()
  expect(rows(bound)).toEqual({ raw: 1, inputs: 0 })
  expect(add).not.toHaveBeenCalled()
  expect(post).not.toHaveBeenCalled()
})

it.each([
  ['A3-bot-id', { bot_id: 'B1' }],
  ['A3-bot-subtype', { subtype: 'bot_message' }],
  ['A3-self', { user: config.slack.botUserId }],
  ['A3-no-mention', { text: 'hello <@OTHER>' }],
] as const)('%s persists without registering, reacting or replying', async (_id, change) => {
  await deliver(change)
  expect(rows(bound)).toEqual({ raw: 1, inputs: 0 })
  expect(add).not.toHaveBeenCalled()
  expect(post).not.toHaveBeenCalled()
})

it.each([
  ['registration-key', { ...body, event_id: 'Ev2' }],
  ['registration-key-team-delivery', { ...body, team_id: 'T2' }],
] as const)(
  '%s acknowledges distinct bound keys and ignores the exact replay (registration-at-reaction)',
  async (_id, second) => {
    await deliver()
    expect(add.mock.calls).toEqual([[eyes]])
    await deliver({}, second)
    expect(add.mock.calls).toEqual([[eyes], [eyes]])
    await deliver({}, second)
    expect(add.mock.calls).toEqual([[eyes], [eyes]])
    expect(rows(bound)).toEqual({ raw: 1, inputs: 1 })
    expect(rows(bound, second)).toEqual({ raw: 1, inputs: 1 })
    expect(post).toHaveBeenCalledTimes(2)
    expect(await Promise.all(add.mock.results.map(call => call.value))).toEqual([
      { raw: 1, inputs: 1 },
      { raw: 1, inputs: 1 },
    ])
  },
)

it.each([
  ['registration-key-team', 'T2', bound],
  ['registration-key-channel', body.team_id, 'C_OTHER'],
])(
  '%s keeps a prior input with one different key component independent',
  async (_id, team, channel) => {
    new SqliteInputStore(db).register({
      teamId: team,
      channelId: channel,
      eventId: body.event_id,
      threadTs: mention.thread_ts,
      text: mention.text,
    })
    await deliver()
    expect(rows(channel, { ...body, team_id: team })).toEqual({ raw: 0, inputs: 1 })
    expect(rows(bound)).toEqual({ raw: 1, inputs: 1 })
    expect(add.mock.calls).toEqual([[eyes]])
    expect(post).toHaveBeenCalledOnce()
    await deliver()
    expect(rows(bound)).toEqual({ raw: 1, inputs: 1 })
    expect(add.mock.calls).toEqual([[eyes]])
    expect(post).toHaveBeenCalledOnce()
  },
)

it.each([
  ['bypass', '<@U_BOT> run refine: #13'],
  ['backlog', '<@U_BOT> show issue #12'],
  ['clarify', '<@U_BOT>'],
  ['answer', mention.text],
  ['sandbox-needed', '<@U_BOT> change a file'],
  ['mixed', '<@U_BOT> explain and change a file'],
  ['notice', '<@U_BOT> explain this'],
])('registered-mention-routing acknowledges the %s route', async (route, text) => {
  if (route === 'notice') complete.mockRejectedValueOnce(new Error('coordinator unavailable'))
  if (route === 'sandbox-needed' || route === 'mixed') {
    const verdict = route === 'mixed' ? 'mixed' : 'needs-sandbox'
    complete.mockResolvedValueOnce(
      JSON.stringify({ verdict, confidence: 'high', deferred: 'change a file' }),
    )
  }
  await deliver({ text })
  expect(records.map(record => record.obj)).toContainEqual(
    expect.objectContaining({ event: 'triage.decision', outcome: route, eventId: body.event_id }),
  )
  if (route === 'bypass') {
    expect(complete).not.toHaveBeenCalled()
    expect(post.mock.calls).toEqual([
      [
        expect.objectContaining({
          channel: bound,
          thread_ts: mention.thread_ts,
          text: expect.stringContaining("isn't available"),
        }),
      ],
    ])
  }
  expect(rows(bound)).toEqual({ raw: 1, inputs: 1 })
  expect(add.mock.calls).toEqual([[eyes]])
  expect(await add.mock.results[0]!.value).toEqual({ raw: 1, inputs: 1 })
})

it('registered-mention-routing-backlog acknowledges a connector-backed reply', async () => {
  await deliver({ text: '<@U_BOT> show issue #12' })
  expect(rows(bound)).toEqual({ raw: 1, inputs: 1 })
  expect(add.mock.calls).toEqual([[eyes]])
  expect(getIssue).toHaveBeenCalledWith({ owner: 'learnn-com', name: 'learnn-tag' }, 12)
  expect(post.mock.calls).toEqual([
    [
      expect.objectContaining({
        channel: bound,
        thread_ts: mention.thread_ts,
        text: '#12 — Connector fixture (open)',
      }),
    ],
  ])
})

it('mention-eligibility registers a human file_share mention', async () => {
  await deliver({ subtype: 'file_share' })
  expect(rows(bound)).toEqual({ raw: 1, inputs: 1 })
  expect(add.mock.calls).toEqual([[eyes]])
  expect(post).toHaveBeenCalledOnce()
})

it.each([
  ['top-level', topLevel, '10.1'],
  ['threaded', mention, '9.1'],
] as const)(
  'message-target registers and replies to the %s root and reacts to the message',
  async (_case, event, threadTs) => {
    await send(event)
    const thread = db
      .prepare('SELECT thread_ts FROM inputs WHERE team_id=? AND channel_id=? AND event_id=?')
      .pluck()
      .get(body.team_id, bound, body.event_id)
    expect(thread).toBe(threadTs)
    expect(post.mock.calls).toEqual([
      [expect.objectContaining({ channel: bound, thread_ts: threadTs })],
    ])
    expect(add.mock.calls).toEqual([[eyes]])
    expect(await add.mock.results[0]!.value).toEqual({ raw: 1, inputs: 1 })
  },
)
