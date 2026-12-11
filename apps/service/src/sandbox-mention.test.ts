import { createRequire } from 'node:module'
import { afterAll, beforeAll, beforeEach, expect, it, vi } from 'vitest'
import type { ManagedAgentsEvent, SessionDefinition } from '@learnn/execution'
import { makeTestConfig, openTestDb } from '@learnn/shared/test-utils'

const db = openTestDb()
const config = makeTestConfig()
const channel = config.channel.channelId
const thread = '1.0001'
const mention = { channel, user: 'U1', ts: '2.0001', thread_ts: thread, text: '<@U_BOT> edit docs' }
const anchor = '3.0001'
const reaction = vi.fn(async () => {})
const post = vi.fn(async (_args: { text: string }) => ({ ts: anchor }))
const edit = vi.fn(async (_args: { text: string }) => ({}))
const classify = vi.fn(async () => JSON.stringify({ verdict: 'needs-sandbox', confidence: 'high' }))
const head = vi.fn(async () => ({ ok: true, value: 'a'.repeat(40) }))
const open = vi.fn(async (_definition: SessionDefinition) => ({ sessionId: 'job-19' }))
const close = vi.fn(async (_sessionId: string) => {})
let running: Promise<void> | undefined
let firstChunk: string
let terminal: ManagedAgentsEvent
type Handler = (arg: {
  event: typeof mention
  body: { team_id: string; event_id: string }
}) => Promise<void>
let handle: Handler

beforeAll(async () => {
  const require = createRequire(import.meta.url)
  const bolt = createRequire(require.resolve('@learnn/slack')).resolve('@slack/bolt')
  vi.stubEnv('SANDBOX_PROVIDER', 'docker-pi')
  vi.stubEnv('SANDBOX_CHANNEL_PROVIDERS', JSON.stringify({ [channel]: 'managed-agents' }))
  vi.doMock(bolt, () => ({
    LogLevel: { INFO: 'info' },
    App: class {
      client = { reactions: { add: reaction }, chat: { postMessage: post, update: edit } }
      event(type: string, handler: Handler) {
        if (type === 'app_mention') handle = handler
      }
      async start() {}
    },
  }))
  vi.doMock('@learnn/shared', async original => ({
    ...(await original<typeof import('@learnn/shared')>()),
    loadConfig: () => config,
    openDb: () => db,
  }))
  vi.doMock('@learnn/slack', () => import('../../../packages/slack/src/index.js'))
  vi.doMock('@learnn/session', async () => ({
    ...(await import('../../../packages/session/src/index.js')),
    RealAnthropicClient: class {
      complete = classify
    },
  }))
  vi.doMock('@learnn/connectors', async original => ({
    ...(await original<typeof import('@learnn/connectors')>()),
    RestGitHubReadApi: class {
      getRemoteHead = head
    },
  }))
  vi.doMock('@learnn/execution', async original => ({
    ...(await original<typeof import('@learnn/execution')>()),
    AnthropicManagedAgentsSdk: class {
      openSession = open
      closeSession = close
      async *events(): AsyncIterable<ManagedAgentsEvent> {
        yield { type: 'output', text: firstChunk }
        yield { type: 'output', text: ' second' }
        await running
        yield terminal
      }
    },
  }))
  await import('./main.js')
})
beforeEach(() => {
  vi.clearAllMocks()
  db.exec('DELETE FROM raw_events; DELETE FROM inputs')
  running = undefined
  firstChunk = 'first'
  terminal = { type: 'failed', reason: 'stream lost' }
})
afterAll(() => {
  db.close()
  vi.unstubAllEnvs()
})

function deliver(event = mention, id = 'Ev19') {
  return handle({ event, body: { team_id: 'T1', event_id: id } })
}

it('routes one registered sandbox mention to the configured provider and edits its thread post through failure', async () => {
  await Promise.all([deliver(), deliver()])
  expect(open).toHaveBeenCalledTimes(1)
  expect(open).toHaveBeenCalledWith(
    expect.objectContaining({
      agent: expect.objectContaining({ prompt: 'edit docs' }),
      environment: { repo: config.channel.repo, commit: 'a'.repeat(40) },
    }),
  )
  expect(classify).toHaveBeenCalledTimes(1)
  expect(reaction.mock.calls).toEqual([[{ channel, name: 'eyes', timestamp: mention.ts }]])
  expect(post).toHaveBeenCalledTimes(1)
  expect(post).toHaveBeenCalledWith(expect.objectContaining({ channel, thread_ts: thread }))
  expect(edit.mock.calls.map(([args]) => args.text)).toContain('first second')
  expect(edit).toHaveBeenLastCalledWith(
    expect.objectContaining({
      channel,
      ts: anchor,
      text: expect.stringMatching(/first second[\s\S]*interrupted/i),
    }),
  )
  for (const [args] of edit.mock.calls) expect(args).toMatchObject({ channel, ts: anchor })
})

it('preserves the unbound, bot, command, mixed and uncertain routing boundaries', async () => {
  await deliver({ ...mention, channel: 'C_OTHER' })
  await deliver({ ...mention, user: config.slack.botUserId })
  await deliver({ ...mention, text: '<@U_BOT> run test: docs' }, 'EvCommand')
  classify.mockResolvedValueOnce(
    JSON.stringify({ verdict: 'mixed', confidence: 'high', deferred: 'edit docs' }),
  )
  await deliver(mention, 'EvMixed')
  classify.mockResolvedValueOnce('invalid classification')
  await deliver(mention, 'EvUncertain')
  classify.mockResolvedValueOnce(JSON.stringify({ verdict: 'unknown', confidence: 'high' }))
  await deliver(mention, 'EvUnknown')
  expect(open).not.toHaveBeenCalled()
  expect(edit).not.toHaveBeenCalled()
})

it('fails closed with thread feedback when the selected provider is unavailable', async () => {
  vi.stubEnv('SANDBOX_CHANNEL_PROVIDERS', '{}')
  try {
    await deliver()
    expect(open).not.toHaveBeenCalled()
    expect(post).toHaveBeenCalledOnce()
    expect(post.mock.calls[0]?.[0].text).toMatch(/couldn't start/i)
  } finally {
    vi.stubEnv('SANDBOX_CHANNEL_PROVIDERS', JSON.stringify({ [channel]: 'managed-agents' }))
  }
})

it('publishes the verified output on the progress timestamp before announcing completion', async () => {
  terminal = { type: 'completed' }
  const visible: string[] = []
  edit.mockImplementation(async ({ text }) => {
    if (
      text === 'first second' &&
      db.prepare("SELECT 1 FROM sqlite_master WHERE name='manifests'").get()
    ) {
      if (db.prepare('SELECT 1 FROM manifests WHERE run_id=? AND verified=1').get('job-19'))
        visible.push('verified result')
    }
    if (/run complete/i.test(text)) visible.push('completion')
    return {}
  })
  try {
    await deliver()
    expect(visible).toEqual(['verified result', 'completion'])
    expect(post).toHaveBeenCalledOnce()
    expect(edit).toHaveBeenLastCalledWith(
      expect.objectContaining({
        channel,
        ts: anchor,
        text: expect.stringMatching(/first second[\s\S]*run complete/i),
      }),
    )
  } finally {
    edit.mockReset()
  }
})

it('announces a stopped run in the progress message', async () => {
  terminal = { type: 'stopped' }
  await deliver()
  expect(post).toHaveBeenCalledOnce()
  expect(edit).toHaveBeenLastCalledWith(
    expect.objectContaining({ channel, ts: anchor, text: expect.stringMatching(/stopped/i) }),
  )
})

it('keeps save failure on the progress message and withholds completion', async () => {
  terminal = { type: 'completed' }
  // Reject the verified save after streaming, including on the original broken entry.
  open.mockImplementationOnce(async () => {
    if (db.prepare("SELECT 1 FROM sqlite_master WHERE name='manifests'").get()) {
      db.exec(
        "CREATE TEMP TRIGGER fail_verify BEFORE INSERT ON manifests BEGIN SELECT RAISE(FAIL, 'save failed'); END",
      )
    }
    return { sessionId: 'save-failure' }
  })
  try {
    await deliver()
    expect(post).toHaveBeenCalledOnce()
    expect(edit).toHaveBeenLastCalledWith(
      expect.objectContaining({ ts: anchor, text: expect.stringMatching(/couldn't save/i) }),
    )
    expect(edit.mock.calls.some(([{ text }]) => /run complete/i.test(text))).toBe(false)
  } finally {
    db.exec('DROP TRIGGER IF EXISTS fail_verify')
  }
})

it.each(['sandbox', 'answer'])(
  'lets %s processing proceed while the first visible write waits for the reaction',
  async route => {
    const ack = Promise.withResolvers<void>()
    reaction.mockImplementationOnce(() => ack.promise)
    if (route === 'answer')
      classify.mockResolvedValueOnce('{"verdict":"answerable","confidence":"high"}')
    const delivery = deliver()
    try {
      await new Promise(resolve => setImmediate(resolve))
      expect(classify).toHaveBeenCalled()
      if (route === 'sandbox') expect(open).toHaveBeenCalledOnce()
      expect(post).not.toHaveBeenCalled()
    } finally {
      ack.resolve()
      await delivery
    }
    expect(post).toHaveBeenCalledOnce()
  },
)

it('shows progress while the provider is still opening', async () => {
  const session = Promise.withResolvers<{ sessionId: string }>()
  open.mockImplementationOnce(() => session.promise)
  const delivery = deliver()
  try {
    await new Promise(resolve => setImmediate(resolve))
    expect(post).toHaveBeenCalledWith(
      expect.objectContaining({
        channel,
        thread_ts: thread,
        text: expect.stringMatching(/starting/i),
      }),
    )
  } finally {
    session.resolve({ sessionId: 'slow-start' })
    await delivery
  }
  expect(post).toHaveBeenCalledOnce()
})

it('continues progress and terminal edits when the reaction stalls or fails', async () => {
  vi.useFakeTimers()
  try {
    reaction.mockImplementationOnce(() => new Promise(() => {}))
    const delivery = deliver()
    await vi.advanceTimersByTimeAsync(3000)
    await delivery
    expect(post).toHaveBeenCalledOnce()
    reaction.mockRejectedValueOnce(new Error('missing_scope'))
    await deliver(mention, 'EvFailure')
    expect(post).toHaveBeenCalledTimes(2)
    expect(edit.mock.calls.at(-1)?.[0].text).toMatch(/interrupted/i)
  } finally {
    vi.useRealTimers()
  }
})

it('measures receipt-to-visible reaction and first progress p95 over 20 deliveries', async () => {
  const reactions: number[] = []
  const messages: number[] = []
  for (let i = 0; i < 20; i++) {
    const received = performance.now()
    reaction.mockImplementationOnce(async () => {
      await new Promise(resolve => setTimeout(resolve, 5))
      reactions.push(performance.now() - received)
    })
    post.mockImplementationOnce(async () => {
      messages.push(performance.now() - received)
      return { ts: anchor }
    })
    await deliver(mention, `EvLatency-${i}`)
  }
  await vi.waitFor(() => expect(reactions).toHaveLength(20))
  expect(messages).toHaveLength(20)
  expect(reactions.every((ms, i) => ms <= messages[i]!)).toBe(true)
  const p95 = (values: number[]) => values.toSorted((a, b) => a - b)[18]!
  expect(p95(reactions)).toBeLessThanOrEqual(3000)
  expect(p95(messages)).toBeLessThanOrEqual(15000)
})

it('retains the terminal notice in both Slack representations after a long stream', async () => {
  firstChunk = 'x'.repeat(41000)
  await deliver()
  expect(post).toHaveBeenCalledOnce()
  for (const [{ text }] of edit.mock.calls) expect(text.length).toBeLessThanOrEqual(40000)
  expect(edit).toHaveBeenLastCalledWith(
    expect.objectContaining({
      ts: anchor,
      text: expect.stringMatching(/interrupted/i),
      blocks: [
        { type: 'section', text: { type: 'mrkdwn', text: expect.stringMatching(/interrupted/i) } },
      ],
    }),
  )
})

it('tolerates a deleted message without recording a published result or announcing completion', async () => {
  terminal = { type: 'completed' }
  open.mockResolvedValueOnce({ sessionId: 'deleted-result' })
  edit.mockRejectedValue(
    Object.assign(new Error('Slack API error'), { data: { error: 'message_not_found' } }),
  )
  try {
    await deliver()
    expect(post).toHaveBeenCalledOnce()
    expect(
      db.prepare('SELECT 1 FROM published_results WHERE run_id=?').get('deleted-result'),
    ).toBeUndefined()
    expect(edit.mock.calls.some(([{ text }]) => /run complete/i.test(text))).toBe(false)
  } finally {
    edit.mockReset()
  }
})

it.each(['open', 'edit'])(
  'releases the running session when Slack rejects the progress %s',
  async operation => {
    const end = Promise.withResolvers<void>()
    running = end.promise
    const error = new Error('Slack unavailable')
    if (operation === 'open') post.mockRejectedValueOnce(error)
    else edit.mockRejectedValueOnce(error)
    try {
      await expect(deliver()).rejects.toBe(error)
      expect(close).toHaveBeenCalledExactlyOnceWith('job-19')
      expect(post).toHaveBeenCalledOnce()
    } finally {
      end.resolve()
    }
  },
)

it.each([
  { text: '<@U_BOT> status', files: [], reply: /pending/i },
  { text: '<@U_BOT> edit docs', files: [{ id: 'F1' }], reply: /attachment/i },
])(
  'waits for the reaction before posting thread feedback for $text',
  async ({ text, files, reply }) => {
    const ack = Promise.withResolvers<void>()
    reaction.mockImplementationOnce(() => ack.promise)
    const event = { ...mention, text, files }
    const delivery = deliver(event)
    try {
      await new Promise(resolve => setImmediate(resolve))
      expect(reaction).toHaveBeenCalledOnce()
      expect(post).not.toHaveBeenCalled()
    } finally {
      ack.resolve()
      await delivery
    }
    expect(post.mock.calls[0]?.[0].text).toMatch(reply)
  },
)
