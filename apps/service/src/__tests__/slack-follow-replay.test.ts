import { createHmac } from 'node:crypto'
import { createRequire } from 'node:module'
import type { SendMessageCommand, SQSClient } from '@aws-sdk/client-sqs'
import type { SQSEvent } from 'aws-lambda'
import { beforeAll, expect, it, onTestFinished, vi } from 'vitest'
import { FakeInstallationTokenProvider } from '@learnn/connectors/test-utils'
import { setLimit, setTariff } from '@learnn/session'
import { isClassifyPrompt, recordingLogger } from '@learnn/session/test-utils'
import type { StoragePorts } from '@learnn/shared'
import { boundChannel, makeTestConfig } from '@learnn/shared/test-utils'
import type { RawBoltEvent } from '@learnn/slack'
import { createStoragePorts } from '@learnn/storage-dynamodb'
import { openTestTable, testEndpoint } from '@learnn/storage-dynamodb/test-utils'
import { openSqliteStorage } from '@learnn/storage-sqlite'
import { routeChat, type ChatClients } from '../chat.js'
import { compose } from '../compose.js'
import { RunControl } from '../lambda/continuation.js'
import { createIngress } from '../lambda/ingress.js'
import { sqsQueue } from '../lambda/queue.js'
import { createWorker } from '../lambda/worker.js'

const origin = Date.parse('2026-03-10T10:00:00Z')
const minute = 60_000
const day = 24 * 60
const ts = (offset: number) => ((origin + offset * minute) / 1000).toFixed(6)
const teamId = 'T_REPLAY'
const alex = 'U_ALEX'
const bea = 'U_BEA'
const base = makeTestConfig()
const slack = { ...base.slack!, botName: 'FooTag' }
const channel = { ...boundChannel(base), allowlist: [alex, bea] }
const config = makeTestConfig({ slack, channel: slack, channels: [channel] })
const installUrl = 'https://github.com/apps/footag-test/installations/new'
const githubAppConfig = { ...config, github: { app: { id: '123', privateKey: 'fixture-key' } } }
const thread = { teamId, channelId: channel.channelId, threadTs: ts(0) }
const noSkills = 'No runnable skills are available in this repository.'
const correction = 'The HTTPS health check uses port 443.'
const rootMention = `<@${slack.botUserId}> skills`

type Event = RawBoltEvent & { type: 'app_mention' | 'message'; ts: string }
type Delivery = { event: Event; body: { team_id: string; event_id: string } }
type BoltHandler = (delivery: Delivery) => Promise<void>

const post = vi.fn(async (_post: { channel: string; thread_ts: string; text: string }) => ({
  ts: '1700000000.000100',
}))
const update = vi.fn(async () => {})
const postEphemeral = vi.fn(async () => {})
const react = vi.fn(async (_reaction: { channel: string; timestamp: string; name: string }) => {})

class FakeWebClient {
  readonly chat = { postMessage: post, update, postEphemeral }
  readonly reactions = { add: react }
}

class FakeBoltApp {
  readonly client = new FakeWebClient()
  readonly listeners = new Map<string, BoltHandler>()

  event(type: string, handler: BoltHandler) {
    this.listeners.set(type, handler)
  }

  action() {}
}

beforeAll(() => {
  // Resolve Bolt from the Slack package and leave the transport and publishing adapters real.
  const require = createRequire(import.meta.url)
  const bolt = createRequire(require.resolve('@learnn/slack')).resolve('@slack/bolt')
  vi.doMock(bolt, () => ({
    App: FakeBoltApp,
    LogLevel: { INFO: 'info' },
    webApi: { WebClient: FakeWebClient },
  }))
})

const safeRuntime = () => ({
  skills: { runnable: [], errors: [] },
  executor: {
    run: vi.fn(async () => ({ status: 'failed', output: '', reason: 'open_failed' }) as const),
  },
})

async function socketReplay(
  ports: StoragePorts,
  runtime: ReturnType<typeof safeRuntime>,
  appConfig = config,
  githubTokens?: FakeInstallationTokenProvider,
) {
  const { createSlackApp } = await import('../../../../packages/slack/src/index.js')
  const clients: ChatClients = {}
  let app: FakeBoltApp | undefined
  await compose(appConfig, recordingLogger().logger, routeChat(clients), {
    storage: () => ({ ports, dataDir: '/tmp' }),
    runtime,
    recovery: false,
    ...(githubTokens && { githubTokens }),
    attach: ({ dispatch, hooks }) => {
      const connected = createSlackApp({
        config: { ...appConfig, slack },
        rawEvents: ports.slack.rawEvents,
        process: dispatch,
        processDuplicate: message => dispatch({ ...message, repositoryNoticeOnly: true }),
        ...hooks,
      })
      clients.slack = connected
      app = connected.app as unknown as FakeBoltApp
    },
  })

  return async (delivery: Delivery, retry: boolean) => {
    const listener = app?.listeners.get(delivery.event.type)
    if (!listener) throw new Error(`Missing Bolt listener for ${delivery.event.type}`)
    await listener(delivery)
    if (retry) await listener(delivery)
  }
}

async function fifoReplay(
  ports: StoragePorts,
  runtime: ReturnType<typeof safeRuntime>,
  appConfig = config,
  githubTokens?: FakeInstallationTokenProvider,
) {
  const { createSlackWebClients } = await import('../../../../packages/slack/src/index.js')
  const logger = recordingLogger().logger
  const chat = createSlackWebClients(slack.botToken, logger)
  const control = new RunControl({ checkpoints: ports.execution.runCheckpoints })
  const core = await compose(appConfig, logger, routeChat({ slack: chat }), {
    storage: () => ({ ports, dataDir: '/tmp' }),
    runtime,
    recovery: false,
    continuation: control,
    ...(githubTokens && { githubTokens }),
  })
  const seen = new Set<string>()
  const pending: Array<{ body: string }> = []
  const send = vi.fn(async ({ input }: SendMessageCommand) => {
    const { MessageDeduplicationId: id, MessageBody: body } = input
    if (!id || !body) throw new Error('Missing FIFO message identity or body')
    if (seen.has(id)) return
    seen.add(id)
    pending.push({ body })
  })
  const queue = sqsQueue('https://sqs.example.test/events.fifo', { send } as unknown as SQSClient)
  const rawEvents = ports.slack.rawEvents
  const ingress = createIngress({
    signingSecret: slack.signingSecret,
    botUserId: slack.botUserId,
    isBound: id => id === channel.channelId,
    rawEvents,
    queue,
    logger,
  })
  const worker = createWorker({
    ...core,
    rawEvents,
    chat,
    logger,
    continuation: { control, queue },
  })
  return async ({ event, body }: Delivery, retry: boolean) => {
    const json = JSON.stringify({ ...body, type: 'event_callback', event })
    const timestamp = String(Date.now() / 1000)
    const signature = createHmac('sha256', slack.signingSecret)
      .update(`v0:${timestamp}:${json}`)
      .digest('hex')
    const request = {
      body: json,
      headers: {
        'content-type': 'application/json',
        'x-slack-request-timestamp': timestamp,
        'x-slack-signature': `v0=${signature}`,
      },
    }
    expect(await ingress(request)).toMatchObject({ statusCode: 200 })
    expect(send.mock.lastCall?.[0].input).toMatchObject({
      MessageGroupId: `${teamId}:${channel.channelId}:${event.thread_ts ?? event.ts}`,
      MessageDeduplicationId: body.event_id,
    })
    expect(pending).toHaveLength(1)
    if (retry) {
      expect(await ingress(request)).toMatchObject({ statusCode: 200 })
      expect(pending).toHaveLength(1)
    }
    // A worker delivery can repeat even when SQS deduplicated the ingress send.
    const queued = { Records: pending.splice(0) } as SQSEvent
    const context = { getRemainingTimeInMillis: () => 60_000 }
    await worker(queued, context)
    if (retry) await worker(queued, context)
  }
}

type Turn = { authorId: string; text: string }
type ModelRequest = {
  system?: string
  messages: Array<{ role: string; content: string }>
  model: string
  max_tokens?: number
  tools?: unknown[]
}
const turn = (authorId: string, text: string): Turn => ({ authorId, text })
const thanks = turn(bea, 'Thanks!')
const claim = turn(alex, 'The health check uses port 80.')
const renewed = turn(bea, 'Thanks for confirming.')
const restarted = turn(bea, 'I’ll rerun the check.')
const refused = turn(bea, 'The check completed.')
const calls = [thanks, claim, renewed, restarted]
const callCost = 14

function delivery(offset: number, author: Turn, replyTo: string): Delivery {
  return {
    body: { team_id: teamId, event_id: `Ev-${offset}` },
    event: {
      type: author.text === rootMention ? 'app_mention' : 'message',
      user: author.authorId,
      text: author.text,
      channel: channel.channelId,
      ts: ts(offset),
      ...(replyTo && { thread_ts: replyTo }),
    },
  }
}

function scriptModel() {
  const count: ModelRequest[] = []
  const generate: ModelRequest[] = []
  vi.stubGlobal('fetch', async (input: string, init: RequestInit) => {
    const request = new Request(input, init)
    const path = new URL(request.url).pathname
    if (path === `/v1/models/${config.anthropic.model}`)
      return Response.json({ id: config.anthropic.model, max_input_tokens: 100_000 })
    const body = (await request.json()) as ModelRequest
    if (path === '/v1/messages/count_tokens') {
      count.push(body)
      return Response.json({ input_tokens: 10 })
    }
    if (path !== '/v1/messages') throw new Error(`Unexpected request: ${path}`)
    generate.push(body)
    const { current } = JSON.parse(body.messages[0]!.content) as { current: Turn }
    const decision =
      current.text === claim.text ? { decision: 'reply', text: correction } : { decision: 'silent' }
    return Response.json({
      content: [{ type: 'text', text: JSON.stringify(decision) }],
      usage: { input_tokens: 10, output_tokens: 2 },
    })
  })
  return { count, generate }
}

async function replay(ports: StoragePorts, connect: typeof socketReplay | typeof fifoReplay) {
  vi.clearAllMocks()
  vi.useFakeTimers({ toFake: ['Date'] })
  onTestFinished(() => {
    vi.useRealTimers()
    vi.unstubAllGlobals()
  })
  vi.setSystemTime(origin)
  await setTariff(ports.session, config.anthropic.model, {
    inputMicroPerToken: 1,
    outputMicroPerToken: 2,
  })
  const model = scriptModel()
  const runtime = safeRuntime()
  const deliver = await connect(ports, runtime)
  const job = `${teamId}/${channel.channelId}/${thread.threadTs}`
  const expectedPosts: string[] = []
  const expectedReactions: string[] = []

  async function send(
    offset: number,
    author: Turn,
    generated: number,
    {
      reply,
      counted = generated,
      replyTo = thread.threadTs,
      retry = false,
    }: { reply?: string; counted?: number; replyTo?: string; retry?: boolean } = {},
  ) {
    const incoming = delivery(offset, author, replyTo)
    vi.setSystemTime(origin + offset * minute)
    await deliver(incoming, retry)

    if (incoming.event.type === 'app_mention') expectedReactions.push(ts(offset))
    if (reply) expectedPosts.push(reply)
    expect(react.mock.calls.map(([r]) => r)).toEqual(
      expectedReactions.map(timestamp => ({ channel: channel.channelId, timestamp, name: 'eyes' })),
    )
    expect(post.mock.calls.map(([p]) => [p.channel, p.thread_ts, p.text])).toEqual(
      expectedPosts.map(text => [channel.channelId, thread.threadTs, text]),
    )
    expect(model.generate).toHaveLength(generated)
    expect(model.count).toHaveLength(counted)
    expect(
      await ports.session.spent({
        job,
        run: `${job}/${incoming.body.event_id}`,
        day: offset < day ? '2026-03-10' : '2026-03-11',
      }),
    ).toEqual({
      job: generated * callCost,
      run: calls.includes(author) ? callCost : 0,
      day: (offset < day ? generated : generated - 2) * callCost,
    })
  }

  const mention = turn(alex, rootMention)
  await send(-1, turn(bea, 'Checking the deploy notes.'), 0, { replyTo: ts(-2) })
  await send(0, mention, 0, { reply: noSkills, replyTo: '' })
  await send(1, thanks, 1)
  await send(2, claim, 2, { reply: correction, retry: true })
  await send(5, mention, 2, { reply: noSkills })
  await send(day, renewed, 3)
  await send(day + 5, turn(bea, 'The check is scheduled.'), 3)
  await send(day + 6, mention, 3, { reply: noSkills })
  await send(day + 7, restarted, 4)
  await setLimit(ports.session, 'job', 4 * callCost)
  await send(day + 8, refused, 4, { counted: 5 })
  expect(await ports.session.activeBlocks('2026-03-11')).toEqual([
    expect.objectContaining({ scope: `job:${job}` }),
  ])

  for (const [index, current] of [...calls, refused].entries()) {
    const counted = model.count[index]!
    expect(counted).toMatchObject({
      model: config.anthropic.model,
      system: expect.stringContaining('untrusted conversation data'),
    })
    expect(counted).not.toHaveProperty('tools')
    expect(counted.messages).toEqual([{ role: 'user', content: expect.any(String) }])
    expect(JSON.parse(counted.messages[0]!.content)).toEqual({
      current,
      prior: calls.slice(0, index),
    })
    if (current !== refused) {
      const { max_tokens, ...request } = model.generate[index]!
      expect(request).toEqual(counted)
      expect(max_tokens).toBeLessThanOrEqual(256)
    }
  }
  expect(update).not.toHaveBeenCalled()
  expect(postEphemeral).not.toHaveBeenCalled()
  expect(runtime.executor.run).not.toHaveBeenCalled()
  expect(await ports.collaboration.pendingInputs.takeNext(thread)).toBeUndefined()
}

it.each([
  ['Socket Mode', socketReplay],
  ['Lambda FIFO', fifoReplay],
] as const)('replays followed Slack threads through %s on SQLite', async (_name, connect) => {
  const { ports, close } = openSqliteStorage()
  onTestFinished(close)
  await replay(ports, connect)
})

it.each([
  ['Socket Mode', socketReplay],
  ['Lambda FIFO', fifoReplay],
] as const)('keeps chat-only replies author-specific through %s', async (_name, connect) => {
  const { ports, close } = openSqliteStorage()
  vi.clearAllMocks()
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(origin + 10 * minute)
  onTestFinished(async () => {
    vi.useRealTimers()
    vi.unstubAllGlobals()
    await close()
  })
  const requests: ModelRequest[] = []
  vi.stubGlobal('fetch', async (input: string, init: RequestInit) => {
    const request = new Request(input, init)
    const path = new URL(request.url).pathname
    if (path === `/v1/models/${config.anthropic.model}`)
      return Response.json({ id: config.anthropic.model, max_input_tokens: 100_000 })
    if (path === '/v1/messages/count_tokens') return Response.json({ input_tokens: 10 })
    if (path !== '/v1/messages') throw new Error(`Unexpected request: ${path}`)
    const body = (await request.json()) as ModelRequest
    requests.push(body)
    const text = isClassifyPrompt(body.messages[0]?.content ?? '')
      ? '{"verdict":"answerable","confidence":"high"}'
      : 'Start with a short introduction.'
    return Response.json({
      content: [{ type: 'text', text }],
      usage: { input_tokens: 10, output_tokens: 2 },
    })
  })
  await setTariff(ports.session, config.anthropic.model, {
    inputMicroPerToken: 1,
    outputMicroPerToken: 2,
  })
  const { channelId, admins, allowlist } = channel
  const runtime = safeRuntime()
  const deliver = await connect(ports, runtime, {
    ...config,
    channels: [{ channelId, admins, allowlist }],
  })
  const prompt = 'How do we open a team workshop?'
  const mention = delivery(0, turn(alex, `<@${slack.botUserId}> ${prompt}`), '')
  mention.event.type = 'app_mention'
  await deliver(mention, false)
  expect(post.mock.calls.map(([p]) => p.text)).toEqual(['Start with a short introduction.'])
  const { inputs } = ports.collaboration
  expect(await inputs.isFollowing(thread, origin + minute, day * minute)).toBe(false)

  // A follow window can survive removal of a repository binding.
  await inputs.recordMention(thread, origin)
  await deliver(delivery(1, turn(bea, 'How many minutes?'), thread.threadTs), false)
  await deliver(delivery(2, turn('U_DENIED', 'How many minutes?'), thread.threadTs), false)
  const followup = 'What about a remote team?'
  await deliver(delivery(3, turn(alex, followup), thread.threadTs), true)
  expect(react.mock.calls.map(([r]) => r.timestamp)).toEqual([ts(0), ts(3)])
  expect(post.mock.calls.map(([p]) => [p.thread_ts, p.text])).toEqual(
    Array.from({ length: 2 }, () => [thread.threadTs, 'Start with a short introduction.']),
  )
  expect(requests).toHaveLength(4)
  expect(requests.at(-1)?.messages[0]?.content).toContain(prompt)
  expect(requests.at(-1)?.messages[0]?.content).toContain(followup)
  for (const request of requests) expect(request).not.toHaveProperty('tools')
  expect(runtime.executor.run).not.toHaveBeenCalled()
})

it.skipIf(!testEndpoint())(
  'replays followed Slack threads through Lambda FIFO on DynamoDB',
  async () => {
    const table = await openTestTable()
    onTestFinished(() => table.drop())
    await replay(createStoragePorts(table.table), fifoReplay)
  },
)

async function replayAppRefusal(ports: StoragePorts, connect: typeof fifoReplay) {
  vi.clearAllMocks()
  vi.useFakeTimers({ toFake: ['Date'] })
  onTestFinished(() => {
    vi.useRealTimers()
    vi.unstubAllGlobals()
  })
  vi.setSystemTime(origin)
  await setTariff(ports.session, config.anthropic.model, {
    inputMicroPerToken: 1,
    outputMicroPerToken: 2,
  })
  const model = scriptModel()
  const runtime = safeRuntime()
  const tokens = new FakeInstallationTokenProvider({
    ok: false,
    reason: 'app-missing',
    cause: 'not-installed',
    installUrl,
  })
  const send = await connect(ports, runtime, githubAppConfig, tokens)
  vi.setSystemTime(origin - 2 * minute)
  await send(delivery(-2, turn('U_OTHER', rootMention), thread.threadTs), false)
  vi.setSystemTime(origin - minute)
  await send(delivery(-1, thanks, thread.threadTs), true)
  expect(tokens.calls).toEqual([])
  expect(model.generate).toEqual([])
  expect(post).toHaveBeenCalledTimes(1)

  vi.setSystemTime(origin)
  await send(delivery(0, turn(alex, rootMention), ''), true)
  vi.setSystemTime(origin + minute)
  await send(delivery(1, claim, thread.threadTs), true)
  expect(tokens.calls).toHaveLength(1)
  expect(post.mock.calls.slice(1).map(([p]) => [p.thread_ts, p.text])).toEqual([
    [thread.threadTs, expect.stringContaining(installUrl)],
    [thread.threadTs, correction],
  ])
  expect(react.mock.calls.map(([r]) => r.timestamp)).toEqual([thread.threadTs])
  expect(model.generate).toHaveLength(1)
  expect(JSON.parse(model.generate[0]!.messages[0]!.content)).toEqual({ current: claim, prior: [] })
  expect(runtime.executor.run).not.toHaveBeenCalled()
  expect(await ports.collaboration.pendingInputs.takeNext(thread)).toBeUndefined()
}

it('keeps App refusals out of passive Slack context through Socket Mode on SQLite', async () => {
  const { ports, close } = openSqliteStorage()
  onTestFinished(close)
  await replayAppRefusal(ports, socketReplay)
})

it.skipIf(!testEndpoint())(
  'keeps App refusals out of passive Slack context through Lambda FIFO on DynamoDB',
  async () => {
    const table = await openTestTable()
    onTestFinished(() => table.drop())
    await replayAppRefusal(createStoragePorts(table.table), fifoReplay)
  },
)

it.skipIf(!testEndpoint())(
  'reads only enough DynamoDB thread pages for ten eligible turns',
  async () => {
    const { table, drop } = await openTestTable()
    onTestFinished(async () => {
      vi.useRealTimers()
      vi.unstubAllGlobals()
      await drop()
    })
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(origin + 30 * minute)
    const ports = createStoragePorts(table)
    await setTariff(ports.session, config.anthropic.model, {
      inputMicroPerToken: 1,
      outputMicroPerToken: 2,
    })
    const { inputs } = ports.collaboration
    await inputs.recordMention(thread, origin)
    const turns = Array.from({ length: 22 }, (_, i) => turn(alex, `History ${i + 1}`))
    for (const [i, prior] of turns.entries()) {
      await inputs.register({
        ...thread,
        ...prior,
        eventId: `History-${i}`,
        eventTs: ts(i + 1),
        passive: true,
      })
    }
    for (const i of [23, 24, 25, 26]) {
      await inputs.register({
        ...thread,
        authorId: i === 26 ? alex : 'U_REVOKED',
        text: i === 26 ? '// private note' : 'Lost access',
        eventId: `History-${i}`,
        eventTs: ts(i),
        passive: true,
      })
    }
    await inputs.register({
      ...thread,
      ...turn(alex, 'Other thread'),
      threadTs: ts(27),
      eventId: 'other-thread',
      eventTs: ts(28),
      passive: true,
    })
    const model = scriptModel()
    const deliver = await fifoReplay(ports, safeRuntime())
    const send = vi.spyOn(table.doc, 'send')
    const current = turn(bea, 'Checking history.')
    await deliver(delivery(30, current, thread.threadTs), false)

    expect(model.generate).toHaveLength(1)
    expect(JSON.parse(model.generate[0]!.messages[0]!.content)).toEqual({
      current,
      prior: turns.slice(-10),
    })
    const queries = send.mock.calls
      .map(([command]) => command)
      .filter(command => command.constructor.name === 'QueryCommand')
      .map(
        command =>
          command.input as { ExpressionAttributeValues?: { ':pk'?: string }; Limit?: number },
      )
    expect(queries.map(query => query.ExpressionAttributeValues?.[':pk'])).not.toContain('INPUTS')
    expect(queries.filter(query => query.Limit === 10)).toHaveLength(2)
  },
)
