import { createRequire } from 'node:module'
import { afterAll, beforeAll, beforeEach, expect, it, vi } from 'vitest'
import { renderPublishFailure } from '@learnn/collaboration'
import type { ManagedAgentsEvent, SessionDefinition } from '@learnn/execution'
import { InMemoryObjectStore } from '@learnn/integrity'
import { makeTestConfig, boundChannel } from '@learnn/shared/test-utils'
import { recordingLogger } from '@learnn/session/test-utils'
import { expectProgressBody } from './progress-body.js'
import { openTestDb, SqliteInputStore, sqlitePorts } from '@learnn/storage-sqlite'

const db = openTestDb()
const base = makeTestConfig()
const config = makeTestConfig({ channels: [{ ...boundChannel(base), allowlist: ['U1'] }] })
const channel = boundChannel(config).channelId
const mention = { channel, user: 'U1', ts: '2.1', thread_ts: '1.1', text: '<@U_BOT> edit docs' }
const body = { team_id: 'T1', event_id: 'E1' }
const anchor = '3.2'
const revision = 'a'.repeat(40)
const logger = recordingLogger().logger
const warnings: unknown[] = []
const stops: string[] = []
logger.warn = (entry: unknown) => {
  warnings.push(entry)
}

// Mock exception for the handler installed once by main(). It closes over these
// clients, so each test scripts individual calls without registering a new handler.
// Pause or reject one reaction and vary classification and startup for one mention.
const react = vi.fn(async () => {})
const classify = vi.fn(async () => '{"verdict":"needs-sandbox","confidence":"high"}')
const open = vi.fn(async (_definition: SessionDefinition) => ({ sessionId: 'session' }))
// Post and edit failures must occur at specific points in the SQLite publication sequence.
const post = vi.fn(async (_message: { text: string }) => ({ ts: anchor }))
const edit = vi.fn(
  async (_message: { text: string; ts: string; blocks: { text: { text: string } }[] }) => {},
)
let output: string
let terminal: ManagedAgentsEvent
let streaming: Promise<void> | undefined
let receive: (delivery: { event: typeof mention; body: typeof body }) => Promise<void>

beforeAll(async () => {
  // Module mock exception. Importing main constructs Bolt, database and API clients
  // immediately. Substitute those boundaries to exercise the real startup wiring offline.
  // Load the Slack and session entry points through Vitest so Bolt uses the fake App.
  const require = createRequire(import.meta.url)
  const bolt = createRequire(require.resolve('@learnn/slack')).resolve('@slack/bolt')
  const { webApi } = await vi.importActual<{ webApi: unknown }>(bolt)
  vi.doMock(bolt, () => ({
    webApi,
    App: class {
      client = { reactions: { add: react }, chat: { postMessage: post, update: edit } }
      event(name: string, handler: typeof receive) {
        if (name === 'app_mention') receive = handler
      }
      action() {}
      async start() {}
    },
    LogLevel: { INFO: 'info' },
  }))
  vi.doMock('@learnn/storage-sqlite', async original => ({
    ...(await original<typeof import('@learnn/storage-sqlite')>()),
    openDb: () => db,
  }))
  vi.doMock('@learnn/shared', async original => ({
    ...(await original<typeof import('@learnn/shared')>()),
    loadConfig: () => config,
    createLogger: () => logger,
  }))
  vi.doMock('@learnn/slack', () => import('../../../../packages/slack/src/index.js'))
  vi.doMock('@learnn/session', async () => ({
    ...(await import('../../../../packages/session/src/index.js')),
    RealAnthropicClient: class {
      complete = classify
    },
  }))
  vi.doMock('@learnn/connectors', async original => ({
    ...(await original<typeof import('@learnn/connectors')>()),
    RestGitHubBacklogApi: class {
      async listIssues() {
        return { ok: false, detail: 'HTTP 401' }
      }
    },
    RestGitHubReadApi: class {
      async getRemoteHead() {
        return { ok: true, value: revision }
      }
    },
  }))
  vi.doMock('@learnn/execution', async original => ({
    ...(await original<typeof import('@learnn/execution')>()),
    // No git offline. The repository declares no tracker.
    checkoutSkills: async () => ({
      commit: revision,
      skills: { runnable: [], errors: [] },
      githubTracker: false,
      adoption: '',
    }),
    AnthropicManagedAgentsSdk: class {
      openSession = open
      async capturePatch() {
        return null
      }
      async closeSession(id: string) {
        stops.push(id)
      }
      async *events(): AsyncIterable<ManagedAgentsEvent> {
        yield { type: 'output', text: output }
        yield { type: 'output', text: ' tail' }
        await streaming
        yield terminal
      }
    },
  }))
  vi.doMock('../sandbox-result.js', async original => ({
    ...(await original<typeof import('../sandbox-result.js')>()),
    objectStoreFromEnv: () => new InMemoryObjectStore(),
  }))
  vi.stubEnv('SANDBOX_PROVIDER', 'docker-pi')
  vi.stubEnv('ANTHROPIC_AGENT_ID', 'agent')
  vi.stubEnv('ANTHROPIC_ENVIRONMENT_ID', 'env')
  vi.stubEnv('SANDBOX_CHANNEL_PROVIDERS', JSON.stringify({ [channel]: 'managed-agents' }))
  await import('../main.js')
})
beforeEach(() => {
  vi.resetAllMocks()
  warnings.length = 0
  stops.length = 0
  db.exec('DELETE FROM raw_events; DELETE FROM inputs')
  db.exec('DELETE FROM connector_state; DELETE FROM connector_queue')
  for (const table of ['manifests', 'published_results', 'thread_sandboxes']) {
    if (db.prepare('SELECT 1 FROM sqlite_master WHERE name=?').get(table))
      db.exec('DELETE FROM ' + table)
  }
  output = 'first'
  terminal = { type: 'completed' }
  streaming = undefined
})
afterAll(() => {
  db.close()
  vi.unstubAllEnvs()
})

function deliver(event = mention, id = body.event_id) {
  return receive({ event, body: { ...body, event_id: id } })
}
const turn = () => new Promise(resolve => setImmediate(resolve))

function captureProgress(refuseVerified = false) {
  const writes: { fields: string[]; verified: boolean; published: boolean }[] = []
  edit.mockImplementation(async ({ text, blocks }) => {
    const verified = !!db
      .prepare('SELECT 1 FROM manifests WHERE run_id=? AND verified=1')
      .get('session')
    const published = !!db.prepare('SELECT 1 FROM published_results WHERE run_id=?').get('session')
    writes.push({ fields: [text, blocks[0]!.text.text], verified, published })
    if (refuseVerified && verified && !published) {
      refuseVerified = false
      throw new Error('publication refused')
    }
  })
  return writes
}

function expectPublication(writes: ReturnType<typeof captureProgress>, published: boolean) {
  expect(writes.map(w => [w.verified, w.published])).toEqual([
    [false, false],
    [false, false],
    [true, false],
    [true, published],
  ])
  for (const field of writes[0]!.fields) expectProgressBody(field, 'first')
  for (const write of writes.slice(1, 3))
    for (const field of write.fields) expectProgressBody(field, 'first tail')
  for (const [message] of edit.mock.calls) expect(message).toMatchObject({ channel, ts: anchor })
}

it('registers before reacting, starts one configured conversation, and publishes before completion', async () => {
  const key = [body.team_id, channel, body.event_id]
  const registered: unknown[] = []
  react.mockImplementationOnce(async () => {
    for (const table of ['raw_events', 'inputs']) {
      registered.push(
        db
          .prepare('SELECT 1 FROM ' + table + ' WHERE team_id=? AND channel_id=? AND event_id=?')
          .pluck()
          .get(...key),
      )
    }
  })
  const writes = captureProgress()
  await Promise.all([deliver(), deliver()])
  expect(registered).toEqual([1, 1])
  expect(react.mock.calls).toEqual([[{ channel, timestamp: mention.ts, name: 'eyes' }]])
  expect(open).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({
      agent: expect.objectContaining({ prompt: 'edit docs' }),
      environment: { repo: boundChannel(config).repo, commit: revision },
    }),
  )
  const inThread = { channel, thread_ts: mention.thread_ts }
  expect(post.mock.calls).toMatchObject([
    [{ ...inThread, text: expect.stringContaining('default repository') }],
    [inThread],
  ])
  expectPublication(writes, true)
  for (const field of writes[3]!.fields) expect(field).toBe('first tail\n\nRun complete.')
})

it('offers propose_memory to the managed agent started from a mention', async () => {
  await deliver()
  expect(open).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({
      agent: expect.objectContaining({
        tools: [
          { type: 'agent_toolset_20260401' },
          expect.objectContaining({ type: 'custom', name: 'propose_memory' }),
        ],
      }),
    }),
  )
})

it('rejects unbound, bot, note, anonymous and already registered mentions before feedback', async () => {
  await deliver({ ...mention, channel: 'C_OTHER' })
  await deliver({ ...mention, user: config.channel.botUserId }, 'bot')
  await deliver({ ...mention, text: '<@U_BOT> // note' }, 'note')
  await deliver({ ...mention, user: '' }, 'anonymous')
  await new SqliteInputStore(db).register({
    teamId: 'T1',
    channelId: channel,
    eventId: 'prior',
    threadTs: '1.1',
    text: mention.text,
  })
  await deliver(mention, 'prior')
  expect(react).not.toHaveBeenCalled()
  expect(post).not.toHaveBeenCalled()
  expect(open).not.toHaveBeenCalled()
})

it.each([
  '{"verdict":"unexpected","confidence":"high"}',
  'not JSON',
  '[{"verdict":"needs-sandbox","confidence":"high"}]',
  'Verdict: [{"verdict":"needs-sandbox","confidence":"high"}]',
  '```json\n[{"verdict":"needs-sandbox","confidence":"high"}]\n```',
  '{"verdict":["needs-sandbox"],"confidence":"high"}',
  '{"verdict":"needs-sandbox","confidence":["high"]}',
  '{"verdict":"needs-sandbox","confidence":"low"}',
  '{"verdict":"mixed","confidence":"high"}',
])('keeps %s on the existing reply path', async verdict => {
  classify.mockResolvedValueOnce(verdict)
  await deliver()
  expect(react).toHaveBeenCalledOnce()
  expect(post).toHaveBeenCalledOnce()
  expect(open).not.toHaveBeenCalled()
})

it.each(['sandbox', 'status', 'answer'])(
  'orders visible feedback while the %s route is processing',
  async route => {
    const reaction = Promise.withResolvers<void>()
    react.mockImplementationOnce(() => reaction.promise)
    if (route === 'answer')
      classify
        .mockResolvedValueOnce('{"verdict":"answerable","confidence":"high"}')
        .mockResolvedValueOnce('Hello')
    const delivery = deliver(route === 'status' ? { ...mention, text: '<@U_BOT> status' } : mention)
    try {
      await turn()
      if (route === 'sandbox') expect(open).toHaveBeenCalledOnce()
      if (route === 'answer') expect(classify).toHaveBeenCalledTimes(2)
      expect(post).not.toHaveBeenCalled()
    } finally {
      reaction.resolve()
      await delivery
    }
    expect(post).toHaveBeenCalledOnce()
  },
)

it('keeps outage notices and queued replies on the thread waiting for its reaction', async () => {
  const reaction = Promise.withResolvers<void>()
  react.mockImplementationOnce(() => reaction.promise)
  const first = deliver({ ...mention, text: '<@U_BOT> list open issues' })
  try {
    await turn()
    await deliver({ ...mention, thread_ts: '8.1', ts: '8.2', text: '<@U_BOT> status' }, 'other')
  } finally {
    reaction.resolve()
    await first
  }
  const notice = post.mock.calls.find(([m]) => m.text.includes('is unavailable'))
  expect(notice?.[0]).toMatchObject({ thread_ts: mention.thread_ts })
  const payload = db.prepare('SELECT payload FROM connector_queue').pluck().get() as string
  expect(JSON.parse(payload).thread).toEqual({ channelId: channel, threadTs: mention.thread_ts })
})

it('shows startup before a slow provider returns and reports open failure on that post', async () => {
  const started = Promise.withResolvers<void>()
  open.mockImplementationOnce(async () => {
    await started.promise
    throw new Error('provider unavailable')
  })
  const delivery = deliver()
  try {
    await turn()
    expect(post.mock.calls[0]?.[0].text).toMatch(/starting/i)
  } finally {
    started.resolve()
    await delivery
  }
  expect(post).toHaveBeenCalledOnce()
  expect(edit.mock.lastCall?.[0]).toMatchObject({
    ts: anchor,
    text: expect.stringMatching(/couldn't start/i),
  })
})

it('skips an empty first chunk without losing later output or completion', async () => {
  output = ''
  edit.mockImplementation(async ({ blocks }) => {
    if (!blocks[0]?.text.text) throw new Error('invalid_blocks')
  })
  await deliver()
  expect(post).toHaveBeenCalledOnce()
  expect(stops).toHaveLength(0)
  expect(edit.mock.lastCall?.[0]).toMatchObject({
    ts: anchor,
    text: expect.stringMatching(/tail[\s\S]*complete/i),
  })
})

it('keeps stopped and interrupted notices visible after long output or a rejected reaction', async () => {
  output = 'x'.repeat(41000)
  for (const status of ['stopped', 'failed'] as const) {
    react.mockRejectedValueOnce(new Error('missing_scope'))
    terminal = status === 'failed' ? { type: status, reason: 'disconnected' } : { type: status }
    await deliver(mention, status)
    const last = edit.mock.lastCall?.[0]
    const notice = status === 'failed' ? /interrupted/i : /stopped/i
    expect(last?.text).toMatch(notice)
    expect(last?.blocks[0]?.text.text).toMatch(notice)
  }
  for (const [message] of edit.mock.calls) {
    expect(message.text.length).toBeLessThanOrEqual(40000)
    expect(message.blocks[0]!.text.text.length).toBeLessThanOrEqual(3000)
  }
  expect(post).toHaveBeenCalledTimes(2)
  expect(warnings.length).toBeGreaterThan(0)
})

it('reports an environment whose agent is not installed without falling back', async () => {
  const channels = sqlitePorts(db).config
  const saved = await channels.getChannelDefaults(channel)
  // The seed made one environment per configured provider; no Docker is set up here.
  await channels.putChannelDefaults({ ...saved, channelId: channel, environmentId: 'pi' })
  try {
    // Another thread: earlier sandboxes locked this one.
    await deliver({ ...mention, ts: '9.2', thread_ts: '9.1' }, 'E-pi')
  } finally {
    await channels.putChannelDefaults({ ...saved, channelId: channel })
  }
  expect(open).not.toHaveBeenCalled()
  expect(post).toHaveBeenCalledOnce()
  expect(post.mock.lastCall?.[0].text).toMatch(/agent .*pi.* not available.*managed-agents/)
  expect(edit).not.toHaveBeenCalled()
})

it('withholds completion if Slack rejects the verified result', async () => {
  const writes = captureProgress(true)
  await deliver()
  expect(post).toHaveBeenCalledOnce()
  expectPublication(writes, false)
  for (const field of writes[3]!.fields) {
    expect(field).toMatch(/posting the result failed/i)
    expect(field).toBe(renderPublishFailure('publication refused'))
  }
  expect(db.prepare('SELECT 1 FROM published_results').get()).toBeUndefined()
})

it('withholds completion when verification fails', async () => {
  open.mockImplementationOnce(async () => {
    db.exec(
      "CREATE TEMP TRIGGER fail_verify BEFORE INSERT ON manifests BEGIN SELECT RAISE(FAIL, 'verification failed'); END",
    )
    return { sessionId: 'session' }
  })
  try {
    await deliver()
  } finally {
    db.exec('DROP TRIGGER IF EXISTS fail_verify')
  }
  expect(post).toHaveBeenCalledOnce()
  expect(edit.mock.lastCall?.[0]).toMatchObject({
    ts: anchor,
    text: expect.stringMatching(/couldn't save/i),
  })
  expect(edit.mock.calls.some(([m]) => /run complete/i.test(m.text))).toBe(false)
})

it('tolerates message deletion without recording a publication or opening a replacement', async () => {
  edit.mockRejectedValueOnce(
    Object.assign(new Error('deleted'), { data: { error: 'message_not_found' } }),
  )
  await deliver()
  expect(warnings.length).toBeGreaterThan(0)
  expect(post).toHaveBeenCalledOnce()
  expect(db.prepare('SELECT 1 FROM published_results').get()).toBeUndefined()
  expect(edit.mock.calls.some(([m]) => /run complete/i.test(m.text))).toBe(false)
})

it.each(['open', 'update'])(
  'stops the live provider once after Slack %s failure',
  async operation => {
    const hold = Promise.withResolvers<void>()
    streaming = hold.promise
    const error = new Error('Slack unavailable')
    if (operation === 'open') post.mockRejectedValueOnce(error)
    else edit.mockRejectedValueOnce(error)
    try {
      await expect(deliver()).rejects.toBe(error)
      expect(stops).toEqual(['session'])
      expect(post).toHaveBeenCalledOnce()
      if (operation === 'update') {
        expect(edit.mock.lastCall?.[0]).toMatchObject({
          ts: anchor,
          text: expect.stringMatching(/interrupt|failed/i),
        })
      }
      await deliver()
      expect(open).toHaveBeenCalledOnce()
      expect(db.prepare('SELECT state FROM inputs').pluck().get()).toBe('completed')
    } finally {
      hold.resolve()
    }
  },
)

it('bounds a stalled reaction and continues with progress', async () => {
  vi.useFakeTimers()
  react.mockImplementationOnce(() => new Promise(() => {}))
  try {
    const delivery = deliver()
    await vi.advanceTimersByTimeAsync(3000)
    await delivery
    expect(post).toHaveBeenCalledOnce()
    expect(edit.mock.lastCall?.[0].text).toMatch(/complete/i)
  } finally {
    vi.useRealTimers()
  }
})

it('meets receipt-to-visible p95 with fake Slack and provider clients', async () => {
  const reactions: number[] = []
  const progress: number[] = []
  for (let i = 0; i < 20; i++) {
    const start = performance.now()
    react.mockImplementationOnce(async () => {
      await turn()
      reactions.push(performance.now() - start)
    })
    post.mockImplementationOnce(async () => {
      progress.push(performance.now() - start)
      return { ts: anchor }
    })
    await deliver(mention, 'latency-' + i)
  }
  expect(reactions).toHaveLength(20)
  expect(progress).toHaveLength(20)
  expect(reactions.every((ms, i) => ms <= progress[i]!)).toBe(true)
  const p95 = (values: number[]) => values.toSorted((a, b) => a - b)[18]!
  console.info('Fake Slack p95 (20 deliveries, ms)', {
    reaction: p95(reactions),
    firstProgress: p95(progress),
  })
  expect(p95(reactions)).toBeLessThanOrEqual(3000)
  expect(p95(progress)).toBeLessThanOrEqual(15000)
})
