import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// r3-g1 / r2-9: service-level AC-1 Retry-After — the real GitHub path must carry the response's
// Retry-After into withRetry. Real session, connectors and sqlite (:memory:); only Slack transport
// and `fetch` (the GitHub REST boundary) are faked; time is fake so backoff is deterministic.
const slack = vi.hoisted(() => ({
  process: undefined as undefined | ((e: unknown) => Promise<void>),
  replies: [] as Array<{ channelId: string; threadTs: string; text: string }>,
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
            slack.replies.push(r)
          },
        },
      }
    },
  }
})

const ISSUE = { number: 7, title: 'Fix login', state: 'open', html_url: 'u', labels: [] }
const WINDOW_MS = 20_000
let windowMs = WINDOW_MS
let blockStatus = 429
let retryAfter: string | null = '20'
let t0 = 0
let times: number[] = []
let n = 0

const respond = (url: string): Response => {
  const blocked = Date.now() < t0 + windowMs
  const ra = blocked ? retryAfter : null
  return {
    ok: !blocked,
    status: blocked ? blockStatus : 200,
    headers: { get: (k: string) => (k.toLowerCase() === 'retry-after' ? ra : null) },
    json: async () => (/\/issues\/\d+$/.test(url) ? ISSUE : [ISSUE]),
  } as unknown as Response
}

const env = {
  SLACK_BOT_TOKEN: 'x',
  SLACK_APP_TOKEN: 'x',
  SLACK_SIGNING_SECRET: 'x',
  SLACK_BOT_USER_ID: 'U_BOT',
  SLACK_BOT_NAME: 'Learnn',
  ANTHROPIC_API_KEY: 'x',
  ANTHROPIC_MODEL: 'm',
  FOO_TAG_CHANNEL_ID: 'C1',
  FOO_TAG_ALLOWLIST: 'U1',
  FOO_TAG_ADMINS: '',
  FOO_TAG_REPO: 'o/r',
  DB_PATH: ':memory:',
}

async function say(text: string, advanceMs: number): Promise<void> {
  n++
  const done = slack.process!({
    teamId: 'T1',
    channelId: 'C1',
    eventId: `Ev${n}`,
    userId: 'U1',
    text: `<@U_BOT> ${text}`,
    ts: `1700000000.00${n}00`,
  })
  await vi.advanceTimersByTimeAsync(advanceMs)
  await done
  await vi.advanceTimersByTimeAsync(0)
}

const texts = (): string[] => slack.replies.map(r => r.text)
const unavailableNotices = (): string[] =>
  texts().filter(t => t.includes('`github` is unavailable'))

beforeEach(async () => {
  vi.useFakeTimers()
  vi.resetModules()
  slack.replies.length = 0
  slack.process = undefined
  blockStatus = 429
  retryAfter = '20'
  windowMs = WINDOW_MS
  times = []
  n = 0
  for (const [k, v] of Object.entries(env)) vi.stubEnv(k, v)
  vi.stubGlobal('fetch', async (url: string) => {
    times.push(Date.now())
    return respond(String(url))
  })
  await import('../main.js')
  await vi.advanceTimersByTimeAsync(0)
  t0 = Date.now()
})

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
  process.exitCode = undefined
})

function expectWaitedThenAnswered(): void {
  expect(times).toHaveLength(2)
  expect((times[1] ?? 0) - (times[0] ?? 0)).toBeGreaterThanOrEqual(WINDOW_MS)
  expect(unavailableNotices()).toHaveLength(0)
  expect(texts().filter(t => t.includes('Fix login'))).toHaveLength(1)
}

describe('service-level Retry-After on the real GitHub path (AC-1)', () => {
  it('r3-g1-c1: control — 429 without Retry-After is retried on backoff and answered, no notice', async () => {
    retryAfter = null
    windowMs = 1000
    await say('list open issues', 60_000)
    expect(times.length).toBeGreaterThanOrEqual(2)
    expect(texts().join('\n')).toContain('Fix login')
    expect(unavailableNotices()).toHaveLength(0)
  })

  it('r3-g1-w1: 429 + Retry-After 20 on a list read waits >=20s, 2 fetches, answer, no notice', async () => {
    await say('list open issues', 60_000)
    expectWaitedThenAnswered()
  })

  it('r3-g1-w2: 429 + Retry-After 20 on an issue-number read waits >=20s, 2 fetches, answer, no notice', async () => {
    await say('issue #7', 60_000)
    expectWaitedThenAnswered()
  })

  it('r3-g1-w3: 503 + Retry-After 20 waits >=20s, 2 fetches, answer, no notice', async () => {
    blockStatus = 503
    await say('list open issues', 60_000)
    expectWaitedThenAnswered()
  })
})
