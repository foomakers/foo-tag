import { expect, it, onTestFinished, vi } from 'vitest'
import { presentBudgetBlock } from '@learnn/collaboration'
import { setLimit, setTariff } from '@learnn/session'
import { isClassifyPrompt, recordingLogger } from '@learnn/session/test-utils'
import {
  makeTestConfig,
  boundChannel,
  FakeConversationPublisher,
  makeChannelMessage,
} from '@learnn/shared/test-utils'
import { toMrkdwn, type SlackTransportDeps } from '@learnn/slack'
import { recordingProgress } from '@learnn/slack/test-utils'
import { openTestDb, sessionStore } from '@learnn/storage-sqlite'

const base = makeTestConfig()
const config = makeTestConfig({ channels: [{ ...boundChannel(base), allowlist: ['U_HUMAN'] }] })
const { model } = config.anthropic
const { channelId } = boundChannel(config)
const count = '/v1/messages/count_tokens'
const generate = '/v1/messages'
const modelPath = '/v1/models/' + model
const worst = (10 + 2 * 1024) * 10_000
const actual = (4 + 3 + 2 + 2 * 2) * 10_000

async function setup(
  mode: 'priced' | 'unpriced' | 'busy' | 'managed' = 'priced',
  ceiling = 10,
  answer?: () => Promise<Response>,
) {
  const db = openTestDb()
  const store = sessionStore(db)
  if (mode !== 'unpriced')
    await setTariff(store, model, { inputMicroPerToken: 10_000, outputMicroPerToken: 20_000 })
  const publisher = new FakeConversationPublisher()
  const { progress, posts } = recordingProgress()
  const { logger, others: warnings } = recordingLogger()
  let dispatch: SlackTransportDeps['process']
  const paths: string[] = []
  const bodies: { messages: { content: string }[] }[] = []

  // Importing main starts Slack and opens SQLite. Replace those startup boundaries
  // and HTTP only, leaving the real coordinator, Anthropic SDK and pipeline intact.
  vi.resetModules()
  vi.useFakeTimers({
    toFake: ['Date', 'setInterval', 'clearInterval', 'setTimeout', 'clearTimeout'],
  })
  vi.setSystemTime(new Date('2026-03-10T10:00:00Z'))
  if (mode === 'managed') {
    vi.stubEnv('SANDBOX_PROVIDER', 'docker-pi')
    vi.stubEnv('SANDBOX_CHANNEL_PROVIDERS', JSON.stringify({ [channelId]: 'managed-agents' }))
    vi.stubEnv('ANTHROPIC_AGENT_ID', 'agent_test')
    vi.stubEnv('ANTHROPIC_ENVIRONMENT_ID', 'env_test')
  }
  onTestFinished(() => {
    vi.useRealTimers()
    vi.unstubAllEnvs()
    vi.unstubAllGlobals()
    db.close()
  })
  vi.doMock('@learnn/storage-sqlite', async original => ({
    ...(await original<typeof import('@learnn/storage-sqlite')>()),
    openDb: () => db,
  }))
  vi.doMock('@learnn/shared', async original => ({
    ...(await original<typeof import('@learnn/shared')>()),
    loadConfig: () => config,
    createLogger: () => logger,
  }))
  vi.doMock('@learnn/slack', async original => ({
    ...(await original<typeof import('@learnn/slack')>()),
    createSlackApp(deps: SlackTransportDeps) {
      dispatch = deps.process
      return { app: { async start() {} }, publisher, progress }
    },
  }))
  vi.stubGlobal('fetch', async (input: string, init: RequestInit) => {
    const request = new Request(input, init)
    const path = new URL(request.url).pathname
    paths.push(path)
    if (path === modelPath)
      return ceiling
        ? Response.json({ id: model, max_input_tokens: ceiling })
        : Response.json({}, { status: 503 })
    if (path.endsWith('/commits/HEAD')) return Response.json({ sha: 'a'.repeat(40) })
    if (path !== count && path !== generate) return Response.json({}, { status: 400 })
    const body = await request.json()
    bodies.push(body)
    if (path === count) return Response.json({ input_tokens: 10 })
    return generation(body.messages[0].content)
  })
  function generation(prompt: string) {
    if (mode === 'managed')
      return Response.json({
        content: [{ type: 'text', text: '{"verdict":"needs-sandbox","confidence":"high"}' }],
        usage: { input_tokens: 10, output_tokens: 1024 },
      })
    if (mode === 'busy')
      return Response.json({}, { status: 503, headers: { 'retry-after-ms': '1' } })
    const classify = isClassifyPrompt(prompt)
    if (!classify && answer) return answer()
    const text = classify ? '{"verdict":"answerable","confidence":"high"}' : 'Hello'
    return Response.json({
      content: [{ type: 'text', text }],
      usage: {
        input_tokens: 4,
        cache_creation_input_tokens: 3,
        cache_read_input_tokens: 2,
        output_tokens: 2,
      },
    })
  }

  await import('../main.js')
  const send = (eventId: string, threadTs = '1.1', text = 'hello', ack = async () => {}) =>
    dispatch(makeChannelMessage({ eventId, threadTs, text: '' + text }), ack)
  const spent = (scope: string) =>
    db.prepare('SELECT spent_micro FROM budget_ledger WHERE scope = ?').pluck().all(scope)
  return { db, send, paths, bodies, spent, replies: publisher.replies, posts, warnings }
}

async function holdFirstAnswer() {
  const started = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  let answers = 0
  const fixture = await setup('priced', 10, async () => {
    if (++answers === 1) {
      started.resolve()
      await release.promise
    }
    return Response.json({
      content: [{ type: 'text', text: 'Hello' }],
      usage: { input_tokens: 10, output_tokens: 1024 },
    })
  })
  await setTariff(sessionStore(fixture.db), model, {
    inputMicroPerToken: 1,
    outputMicroPerToken: 2,
  })
  await setLimit(sessionStore(fixture.db), 'job', 2084) // Two classifications at 13 and one answer at 2058.
  const first = fixture.send('E1')
  await started.promise
  return { ...fixture, first, release: release.resolve }
}

it('rechecks the shared job budget after a concurrent answer in the same thread', async () => {
  const { first, release, send, spent, paths, replies } = await holdFirstAnswer()
  const second = send('E2')
  await vi.advanceTimersByTimeAsync(0)
  expect.soft(paths.filter(path => path === generate)).toHaveLength(2)
  release()
  await Promise.all([first, second])
  expect.soft(spent('job')).toEqual([2071])
  expect(spent('day')).toEqual([2071])
  const text = presentBudgetBlock({ reason: 'job budget limit would be exceeded' })
  expect(replies).toContainEqual({ channelId, threadTs: '1.1', text })
})

it('charges a queued same-thread mention to its own run, not the first event run', async () => {
  const { db, first, release, send, spent } = await holdFirstAnswer()
  await setLimit(sessionStore(db), 'job', 1_000_000)
  await setLimit(sessionStore(db), 'run', 2084) // One event's classification and answer fit; two would not.
  const second = send('E2')
  release()
  await Promise.all([first, second])
  expect(db.prepare('SELECT scope FROM blocks').pluck().all()).toEqual([])
  expect(spent('job')).toEqual([2071 * 2])
})

it('lets another thread proceed while a same-thread follow-up queues behind the exhausted job', async () => {
  const { db, first, release, send, spent, paths } = await holdFirstAnswer()
  const waiting = send('E2')
  // Coordinator runs are serialized: the other thread starts after E1 settles.
  const other = send('E3', '2.1')
  await vi.advanceTimersByTimeAsync(10_000)
  release()
  await Promise.all([first, waiting, other])
  await vi.advanceTimersByTimeAsync(0)
  expect(paths.filter(path => path === generate)).toHaveLength(4)
  expect(spent('job')).toEqual([2071, 2071])
  // E2 queues behind E1 in its thread, then meets the exhausted job limit.
  expect(db.prepare('SELECT scope FROM blocks').pluck().all()).toEqual(['job:T1/C_FOO_TAG/1.1'])
})

it.each(['count', 'refusal', 'generation', 'model'])(
  'cancels triage during %s and ignores a late count after completing the input',
  async stage => {
    const { db, send, paths, replies } = await setup()
    if (stage === 'refusal') await setLimit(sessionStore(db), 'run', 0)
    if (stage === 'model') await setLimit(sessionStore(db), 'day', worst)
    const delayPath = stage === 'generation' ? generate : stage === 'model' ? modelPath : count
    const respond = globalThis.fetch
    const delayed = Promise.withResolvers<void>()
    const started = Promise.withResolvers<AbortSignal>()
    vi.stubGlobal('fetch', async (input: string, init: RequestInit) => {
      const response = await respond(input, init)
      if (new URL(input).pathname === delayPath) {
        started.resolve(init.signal!)
        await delayed.promise // A transport can return a result despite cancellation.
      }
      return response
    })
    const pending = send('E1')
    const signal = await started.promise
    await vi.advanceTimersByTimeAsync(10_000)
    expect.soft(signal.aborted).toBe(true)
    // The coordinator stays occupied until the cancelled call settles.
    delayed.resolve()
    await pending
    expect(db.prepare('SELECT state FROM inputs').pluck().get()).toBe('completed')
    await vi.advanceTimersByTimeAsync(0)
    expect(paths).toEqual(delayPath === count ? [count] : [count, delayPath])
    expect(db.prepare('SELECT * FROM blocks').all()).toEqual([])
    expect(replies).toHaveLength(1)
  },
)

it.each([11, 0])(
  'blocks triage on an underestimated or unavailable input bound (%i)',
  async ceiling => {
    const { db, send, paths, replies, spent } = await setup('managed', ceiling)
    await setLimit(sessionStore(db), 'day', worst)
    await send('E1')
    expect(paths).toEqual([count, modelPath])
    expect(spent('day')).toEqual([])
    expect(replies[0]?.text).toMatch(/Budget block/)
    expect(db.prepare("SELECT count(*) FROM blocks WHERE type='budget'").pluck().get()).toBe(1)
  },
)

it.each(['day', 'run', 'job'] as const)(
  'blocks unmetered Managed Agents before startup with a %s limit',
  async scope => {
    const { db, send, paths, spent, posts } = await setup('managed')
    await setLimit(sessionStore(db), scope, scope === 'day' ? worst : worst * 2)
    await send('E1')
    expect(paths).toEqual([count, modelPath, generate])
    expect(spent('day')).toEqual([worst])
    const reason = `Managed Agents cannot enforce the ${scope} budget limit`
    expect(db.prepare("SELECT reason FROM blocks WHERE type='budget'").pluck().all()).toEqual([
      reason,
    ])
    expect(posts).toMatchObject([
      { channel: channelId, thread_ts: '1.1', text: toMrkdwn(presentBudgetBlock({ reason })) },
    ])
    expect(db.prepare('SELECT state FROM inputs').pluck().get()).toBe('completed')
  },
)

it('blocks Managed Agents when Anthropic is capped, not when another provider is', async () => {
  const { db, send, posts } = await setup('managed')
  const store = sessionStore(db)
  await store.setProviderCap('openai', 0)
  await send('E1')
  expect(await store.activeBlocks('2026-03-10')).toEqual([])
  await store.setProviderCap('anthropic', worst * 10)
  await send('E2', '2.1')
  const reason = 'Managed Agents cannot enforce the monthly cap for provider anthropic'
  expect((await store.activeBlocks('2026-03-10')).map(b => b.reason)).toEqual([reason])
  expect(posts.at(-1)).toMatchObject({
    thread_ts: '2.1',
    text: toMrkdwn(presentBudgetBlock({ reason, binding: 'month' })),
  })
})

it('refuses over the monthly cap, naming the provider and the reset date, and logs one alert', async () => {
  const { db, send, spent, replies, warnings } = await setup()
  const store = sessionStore(db)
  await store.setProviderCap('anthropic', worst + actual)
  await send('E1')
  expect(replies.map(r => r.text)).toEqual(['Hello'])
  expect(spent('day')).toEqual([actual * 2])
  expect(await store.providerMonths('2026-03')).toMatchObject([
    { provider: 'anthropic', used: actual * 2 },
  ])
  await store.setProviderCap('anthropic', actual * 2)
  await send('E2')
  await send('E3')
  const text = presentBudgetBlock({
    reason:
      'monthly cap for provider anthropic would be exceeded, resets on 2026-04-01 (Europe/Rome)',
    binding: 'month',
  })
  expect(replies.slice(1).map(r => r.text)).toEqual([text, text])
  expect(warnings.filter(w => w.obj['event'] === 'budget.cap_alert')).toHaveLength(1)
  await send('E4', '1.1', 'status')
  expect(replies.at(-1)?.text).toContain('month (anthropic) $0.26 / $0.26')
})

it('counts and charges both calls once per Slack event, sharing the job across the thread', async () => {
  const { db, send, paths, bodies, spent, replies } = await setup()
  await setLimit(sessionStore(db), 'run', worst + actual)
  await send('E1')
  await send('E1')
  await send('E2')
  expect(replies.map(r => r.text)).toEqual(['Hello', 'Hello'])
  const call = [count, modelPath, generate]
  expect(paths).toEqual([...call, ...call, ...call, ...call])
  for (const i of [1, 3, 5, 7]) {
    expect(bodies[i]).toMatchObject({ model, max_tokens: 1024 })
    expect(bodies[i - 1]).toMatchObject({ model, messages: bodies[i]!.messages })
  }
  expect(spent('run')).toEqual([actual * 2, actual * 2])
  expect(spent('job')).toEqual([actual * 4])
  expect(spent('day')).toEqual([actual * 4])
})

it('refuses the answer one micro-dollar over the run cap, charging classification only', async () => {
  const { db, send, paths, spent, replies } = await setup()
  await setLimit(sessionStore(db), 'run', worst + actual - 1)
  await send('E1')
  expect(paths).toEqual([count, modelPath, generate, count, modelPath])
  expect(spent('run')).toEqual([actual])
  const text = presentBudgetBlock({ reason: 'run budget limit would be exceeded' })
  expect(replies).toEqual([{ channelId, threadTs: '1.1', text }])
  expect(db.prepare('SELECT state FROM inputs').pluck().get()).toBe('completed')
})

it('waits for acknowledgement and reports the same unpriced model once in each thread', async () => {
  const { db, send, paths, replies } = await setup('unpriced')
  const ack = Promise.withResolvers<void>()
  const first = send('E1', '1.1', 'hello', () => ack.promise)
  await send('E2', '2.1')
  const beforeAck = [...replies]
  ack.resolve()
  await first
  const text = presentBudgetBlock({ reason: 'no price for model ' + model })
  expect(beforeAck).toEqual([{ channelId, threadTs: '2.1', text }])
  expect(replies).toEqual([...beforeAck, { channelId, threadTs: '1.1', text }])
  expect(paths).not.toContain(generate)
  expect(db.prepare('SELECT state FROM inputs').pluck().all()).toEqual(['completed', 'completed'])
  expect(db.prepare("SELECT count(*) FROM blocks WHERE type='budget'").pluck().get()).toBe(1)
})

it('shows latest run, thread job and shared day totals with only applicable blocks', async () => {
  const { db, send, paths, replies } = await setup()
  await send('E1')
  await send('E2')
  await send('E3', '2.1')
  await setLimit(sessionStore(db), 'job', 0)
  await send('E4')
  const calls = paths.length
  await send('E5', '1.1', 'status')
  await send('E6', '2.1', 'status')
  expect(paths).toHaveLength(calls)
  expect(replies.at(-2)?.text).toContain('run $0.26 · job $0.52 / $0.00 · day $0.78')
  expect(replies.at(-2)?.text).toContain('job budget limit would be exceeded')
  expect(replies.at(-1)?.text).toContain('run $0.26 · job $0.26 / $0.00 · day $0.78')
  expect(replies.at(-1)?.text).toContain('Budget blocks: none')
})

it('does not retry or charge a rejected generation', async () => {
  const { send, paths, spent } = await setup('busy')
  await send('E1')
  expect(paths.filter(path => path === generate)).toHaveLength(1)
  expect(spent('day')).toEqual([])
})

it('keeps deterministic commands available with no tariff or provider calls', async () => {
  const { send, paths, replies } = await setup('unpriced')
  await send('E1', '1.1', 'skills')
  expect(paths).toEqual([])
  expect(replies[0]?.text).toMatch(/runnable skills/i)
})
