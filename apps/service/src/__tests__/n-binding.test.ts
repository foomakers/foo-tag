import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { loadConfig } from '@learnn/shared'
import { type Db } from '@learnn/storage-sqlite'

// US-40 F1: two bound channels, GitHub down then back: each queued backlog query replays on
// its own channel's repository and answers in its own channel. Real main; Slack and fetch faked.
let db: Db
vi.mock('@learnn/storage-sqlite', async importOriginal => {
  const shared = await importOriginal<typeof import('@learnn/storage-sqlite')>()
  return { ...shared, openDb: () => (db = shared.openDb(':memory:')) }
})

const slack = vi.hoisted(() => ({
  process: undefined as undefined | ((e: unknown) => Promise<void>),
  replies: [] as Array<{ channelId: string; threadTs: string; text: string }>,
  publish: vi.fn<(reply: { channelId: string; threadTs: string; text: string }) => void>(),
}))

// A real git process would outlive the fake timers. The repository declares no tracker.
vi.mock('@learnn/execution', async importOriginal => ({
  ...(await importOriginal<typeof import('@learnn/execution')>()),
  checkoutSkills: async () => ({
    commit: 'a'.repeat(40),
    skills: { runnable: [], errors: [] },
    githubTracker: false,
    adoption: '',
  }),
}))

vi.mock('@learnn/slack', async importOriginal => {
  const actual = await importOriginal<typeof import('@learnn/slack')>()
  return {
    ...actual,
    createSlackApp: (deps: { process: (e: unknown) => Promise<void> }) => {
      slack.process = deps.process
      return {
        app: { start: async (): Promise<void> => undefined },
        publisher: {
          publishInThread: async (r: { channelId: string; threadTs: string; text: string }) => {
            slack.publish(r)
            slack.replies.push(r)
          },
        },
      }
    },
  }
})

const bindings = [
  { channelId: 'C1', repo: 'org/a', allowlist: ['U1'], admins: [] },
  { channelId: 'C2', repo: 'org/b', allowlist: ['U2'], admins: [] },
]
const env = {
  SLACK_BOT_TOKEN: 'x',
  SLACK_APP_TOKEN: 'x',
  SLACK_SIGNING_SECRET: 'x',
  SLACK_BOT_USER_ID: 'U_BOT',
  SLACK_BOT_NAME: 'Learnn',
  ANTHROPIC_API_KEY: 'x',
  ANTHROPIC_MODEL: 'm',
  FOO_TAG_CHANNELS: JSON.stringify(bindings),
  DB_PATH: ':memory:',
}

let down = true
const urls: string[] = []

async function say(channelId: string, userId: string, text: string, ms: number) {
  const done = slack.process!({
    teamId: 'T1',
    channelId,
    eventId: `Ev-${channelId}`,
    userId,
    text: `<@U_BOT> ${text}`,
    ts: `1700000000.${channelId === 'C1' ? '1' : '2'}00000`,
  })
  await vi.advanceTimersByTimeAsync(ms)
  await done
  await vi.advanceTimersByTimeAsync(0)
}

beforeEach(async () => {
  vi.useFakeTimers()
  vi.resetModules()
  slack.replies.length = 0
  slack.publish.mockReset()
  urls.length = 0
  down = true
  for (const [k, v] of Object.entries(env)) vi.stubEnv(k, v)
  vi.stubGlobal('fetch', async (url: string) => {
    urls.push(String(url))
    const issue = (n: number, title: string) => ({
      number: n,
      title,
      state: 'open',
      html_url: 'u',
      labels: [],
    })
    return {
      ok: !down,
      status: down ? 503 : 200,
      headers: { get: () => null },
      json: async () => [
        String(url).includes('/org/b/') ? issue(2, 'B-issue') : issue(1, 'A-issue'),
      ],
    } as unknown as Response
  })
  await import('../main.js')
  await vi.advanceTimersByTimeAsync(0)
})

afterEach(() => {
  db.close()
  vi.useRealTimers()
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
  process.exitCode = undefined
})

it('F1: recovery replays each channel query on its own repository, in its own channel', async () => {
  await say('C1', 'U1', 'list open issues', 30_000)
  await say('C2', 'U2', 'list open issues', 30_000)
  down = false
  urls.length = 0
  slack.replies.length = 0
  await vi.advanceTimersByTimeAsync(130_000)
  const answers = slack.replies.filter(r => /A-issue|B-issue/.test(r.text))
  expect(answers.map(r => [r.channelId, /A-issue/.test(r.text), /B-issue/.test(r.text)])).toEqual(
    expect.arrayContaining([
      ['C1', true, false],
      ['C2', false, true],
    ]),
  )
  expect(answers).toHaveLength(2)
  // The probe covers every bound repository.
  expect(urls.some(u => u.includes('/org/a/'))).toBe(true)
  expect(urls.some(u => u.includes('/org/b/'))).toBe(true)
})

it('explains how to retry a queued read after its channel becomes chat-only', async () => {
  await say('C1', 'U1', 'list open issues', 30_000)
  const queueStatus = db.prepare('SELECT status FROM connector_queue').pluck()
  expect(queueStatus.all()).toEqual(['queued'])

  vi.clearAllTimers()
  down = false
  urls.length = 0
  slack.replies.length = 0
  const { main } = await import('../main.js')
  const config = loadConfig({
    ...env,
    FOO_TAG_CHANNELS: JSON.stringify([{ channelId: 'C1', allowlist: ['U1'], admins: [] }]),
  })
  await main(config, db)
  await vi.advanceTimersByTimeAsync(130_000)

  expect(slack.replies).toEqual([
    {
      channelId: 'C1',
      threadTs: '1700000000.100000',
      text: expect.stringMatching(/configure a repository.*then ask again/i),
    },
  ])
  expect(urls).toEqual([])
  expect(queueStatus.all()).toEqual(['done'])
})

it.each([
  ['removed', [bindings[1]]],
  ['rebound', [{ ...bindings[0], repo: 'org/new' }, bindings[1]]],
])('blocks the old queued read when its channel is %s', async (_change, remainingBindings) => {
  await say('C1', 'U1', 'list open issues', 30_000)
  await say('C2', 'U2', 'list open issues', 30_000)
  const queueStatus = db.prepare('SELECT status FROM connector_queue ORDER BY id').pluck()
  expect(queueStatus.all()).toEqual(['queued', 'queued'])

  vi.clearAllTimers()
  down = false
  urls.length = 0
  slack.replies.length = 0
  const { main } = await import('../main.js')
  await main(loadConfig({ ...env, FOO_TAG_CHANNELS: JSON.stringify(remainingBindings) }), db)
  await vi.advanceTimersByTimeAsync(130_000)

  expect.soft(urls.some(url => url.includes('/org/a/'))).toBe(false)
  expect.soft(slack.replies.filter(reply => reply.channelId === 'C1')).toEqual([])
  expect.soft(queueStatus.all()).toEqual(['blocked', 'done'])
  expect(slack.replies).toContainEqual({
    channelId: 'C2',
    threadTs: '1700000000.200000',
    text: expect.stringContaining('B-issue'),
  })
})

it('blocks only the chat-only replay when its setup reply cannot be published', async () => {
  await say('C1', 'U1', 'list open issues', 30_000)
  await say('C2', 'U2', 'list open issues', 30_000)
  const queueStatus = db.prepare('SELECT status FROM connector_queue ORDER BY id').pluck()
  expect(queueStatus.all()).toEqual(['queued', 'queued'])

  vi.clearAllTimers()
  down = false
  urls.length = 0
  slack.replies.length = 0
  slack.publish.mockImplementation(reply => {
    if (reply.channelId === 'C1' && /configure a repository/i.test(reply.text))
      throw new Error('Slack publisher rejected setup reply')
  })
  const { main } = await import('../main.js')
  const config = loadConfig({
    ...env,
    FOO_TAG_CHANNELS: JSON.stringify([
      { channelId: 'C1', allowlist: ['U1'], admins: [] },
      bindings[1],
    ]),
  })
  await main(config, db)
  await vi.advanceTimersByTimeAsync(130_000)

  expect(slack.publish).toHaveBeenCalledWith({
    channelId: 'C1',
    threadTs: '1700000000.100000',
    text: expect.stringMatching(/configure a repository/i),
  })
  expect.soft(queueStatus.all()).toEqual(['blocked', 'done'])
  expect.soft(db.prepare('SELECT status FROM connector_state').pluck().all()).toEqual(['available'])
  expect.soft(slack.replies).toContainEqual({
    channelId: 'C2',
    threadTs: '1700000000.200000',
    text: expect.stringContaining('B-issue'),
  })
  expect(urls.some(url => url.includes('/org/a/'))).toBe(false)
})
