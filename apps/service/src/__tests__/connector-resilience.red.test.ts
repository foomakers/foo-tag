import { plainText } from '@learnn/shared'
import { type Db, openTestDb, sessionStore } from '@learnn/storage-sqlite'
import { readPilotActivity } from '@learnn/session'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { makeTestConfig } from '@learnn/shared/test-utils'
import { readActiveSkillRuns, readQueuedJobs, type SkillJob } from '@learnn/session'
import { FakeSkillExecutor } from '@learnn/session/test-utils'

// Mock exception: main opens a private in-memory database on import. Capture
// its real connection to check replay credits and close it after each test.
let db: Db
vi.mock('@learnn/storage-sqlite', async importOriginal => {
  const shared = await importOriginal<typeof import('@learnn/storage-sqlite')>()
  return { ...shared, openDb: () => (db = shared.openDb(':memory:')) }
})

// r2-g2 / r1-6: service-level AC-1/2/3 — the composition root routes real GitHub calls through
// retry/queue/availability. Real session, connectors and sqlite (:memory:); only Slack transport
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
let script: Array<number | 'ok'> = []
let fallback: number | 'ok' = 'ok'
let calls = 0
let n = 0

const respond = (s: number | 'ok', url = ''): Response =>
  ({
    ok: s === 'ok',
    status: s === 'ok' ? 200 : s,
    headers: { get: () => null },
    json: async () => (/\/issues\/\d+$/.test(url) ? ISSUE : [ISSUE]),
  }) as unknown as Response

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

async function say(text: string, advanceMs: number, userId = 'U1'): Promise<void> {
  n++
  const done = slack.process!({
    teamId: 'T1',
    channelId: 'C1',
    eventId: `Ev${n}`,
    userId,
    text: `${text}`,
    ts: `1700000000.00${n}00`,
  })
  await vi.advanceTimersByTimeAsync(advanceMs)
  await done
  await vi.advanceTimersByTimeAsync(0)
}

const texts = (): string[] => slack.replies.map(r => plainText(r.text))
const unavailableNotices = (): string[] =>
  texts().filter(t => t.includes('`github` is unavailable'))

beforeEach(async () => {
  vi.useFakeTimers()
  vi.resetModules()
  slack.replies.length = 0
  slack.process = undefined
  script = []
  fallback = 'ok'
  calls = 0
  n = 0
  for (const [k, v] of Object.entries(env)) vi.stubEnv(k, v)
  vi.stubGlobal('fetch', async (url: string) => {
    calls++
    return respond(script.shift() ?? fallback, String(url))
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

it('r1-1 restores before new mentions and shares all four slots with them', async () => {
  const { main } = await import('../main.js')
  const config = makeTestConfig({
    commandAllowlist: ['U1'],
    channels: [{ channelId: 'C1', repo: 'o/r', allowlist: ['U1'], admins: [] }],
  })
  const db = openTestDb()
  const job: SkillJob = {
    channelId: 'C1',
    userId: 'U1',
    repo: 'o/r',
    skill: 'refine',
    threadTs: 'old',
    input: 'waiting',
    grants: { connectors: [], levels: [] },
  }
  db.prepare('INSERT INTO queued_jobs (job_ref, payload) VALUES (?, ?)').run(
    'old',
    JSON.stringify(job),
  )
  const release = Promise.withResolvers<void>()
  const starts: string[] = []
  const fake = new FakeSkillExecutor()
  await main(config, db, {
    skills: {
      runnable: [
        {
          name: job.skill,
          path: '.agents/skills/refine/SKILL.md',
          frontmatter: { ...job.grants, name: job.skill, description: 'refine' },
        },
      ],
      errors: [],
    },
    executor: {
      async run(invocation) {
        starts.push(invocation.input)
        await release.promise
        return fake.run(invocation)
      },
    },
  })
  await vi.advanceTimersByTimeAsync(0)
  expect(starts).toEqual(['waiting'])
  const mentions = ['a', 'b', 'c', 'd'].map(input =>
    slack.process!({
      teamId: 'T1',
      channelId: 'C1',
      userId: 'U1',
      eventId: input,
      text: `run refine: ${input}`,
      ts: input,
    }),
  )
  await vi.advanceTimersByTimeAsync(0)
  expect(starts).toEqual(['waiting', 'a', 'b', 'c'])
  expect(await readActiveSkillRuns(sessionStore(db))).toEqual({ available: true, value: 4 })
  expect(await readQueuedJobs(sessionStore(db))).toEqual({ available: true, value: 1 })
  expect(slack.replies.at(-1)).toMatchObject({
    threadTs: 'd',
    text: expect.stringContaining('Queued, position 1'),
  })
  release.resolve()
  await Promise.all(mentions)
  await vi.advanceTimersByTimeAsync(0)
  expect(starts.at(-1)).toBe('d')
  expect(await readActiveSkillRuns(sessionStore(db))).toEqual({ available: true, value: 0 })
  expect(await readQueuedJobs(sessionStore(db))).toEqual({ available: true, value: 0 })
  db.close()
})

describe('service-level connector resilience (AC-1/2/3)', () => {
  it('refuses a user outside the channel grants before reaching GitHub', async () => {
    await say('list open issues', 1000, 'U2')
    expect(calls).toBe(0)
    expect(texts()).toEqual([expect.stringMatching(/non (sei autorizzat|hai accesso)/i)])
  })

  it('keeps recovery notices and replay in the accepted thread after a denied status', async () => {
    fallback = 503
    await say('list open issues', 30_000)
    const activeThread = slack.replies[0]?.threadTs
    expect(unavailableNotices()).toHaveLength(1)
    await say('status', 1000, 'U2')
    fallback = 'ok'
    await vi.advanceTimersByTimeAsync(130_000)
    const recovery = slack.replies.filter(r => /is back|Fix login/.test(r.text))
    expect(recovery.map(r => r.threadTs)).toEqual([activeThread, activeThread])
    expect(texts()).toContainEqual(expect.stringMatching(/non (sei autorizzat|hai accesso)/i))
  })

  it('r2-g2-c1: control — healthy GitHub answers once, no notice', async () => {
    await say('list open issues', 1000)
    expect(calls).toBe(1)
    expect(texts().join('\n')).toContain('Fix login')
    expect(unavailableNotices()).toHaveLength(0)
  })

  it('r2-g2-w1: 503 x2 then 200 is retried transparently and answered (AC-1)', async () => {
    script = [503, 503]
    await say('list open issues', 30_000)
    expect(calls).toBe(3)
    expect(texts().join('\n')).toContain('Fix login')
    expect(unavailableNotices()).toHaveLength(0)
  })

  it('r2-g2-w2: persistent 503 retries with backoff, then marks github unavailable + notice + status line (AC-2)', async () => {
    fallback = 503
    await say('list open issues', 30_000)
    expect(calls).toBeGreaterThanOrEqual(3)
    expect(calls).toBeLessThanOrEqual(5)
    expect(unavailableNotices()).toHaveLength(1)
    await say('status', 1000)
    const status = texts().at(-1) ?? ''
    expect(status).toContain('Connector `github`')
    expect(status).toContain('unavailable')
  })

  it('r2-g2-w3: after outage, recovery announces it and executes the queued payload once (AC-3)', async () => {
    fallback = 503
    await say('list open issues', 30_000)
    const before = texts().filter(t => t.includes('Fix login')).length
    fallback = 'ok'
    await vi.advanceTimersByTimeAsync(130_000)
    const all = texts()
    expect(all.some(t => t.includes('`github` is back'))).toBe(true)
    expect(all.filter(t => t.includes('Fix login')).length - before).toBe(1)
    await vi.advanceTimersByTimeAsync(300_000)
    expect(texts().filter(t => t.includes('Fix login')).length - before).toBe(1)
  })

  it('r2-g2-w5: issue-number read (getIssue) 503 x2 then 200 is retried and answered, no notice (AC-1)', async () => {
    script = [503, 503]
    await say('issue #7', 30_000)
    expect(calls).toBe(3)
    expect(texts().join('\n')).toContain('Fix login')
    expect(unavailableNotices()).toHaveLength(0)
  })
  it('r2-g2-w4: revoked key (401) fails fast: one call, key-revoked notice, never probed (AC-2)', async () => {
    fallback = 401
    await say('list open issues', 30_000)
    expect(calls).toBe(1)
    const notices = unavailableNotices()
    expect(notices).toHaveLength(1)
    expect(notices[0]).toContain('key revoked')
    await vi.advanceTimersByTimeAsync(600_000)
    expect(calls).toBe(1)
    expect(unavailableNotices()).toHaveLength(1)
  })
})

it('credits a replay once in its original thread, excluding a queued mixed request', async () => {
  fallback = 503
  const listing = slack.process!({
    eventId: 'original',
    teamId: 'T1',
    channelId: 'C1',
    userId: 'U1',
    text: 'list open issues',
    ts: '1700000000.1',
    threadTs: 'root',
  })
  await vi.advanceTimersByTimeAsync(1)
  await say('status', 30_000)
  await listing
  await say('close issue #7', 100)
  expect(await readPilotActivity(sessionStore(db))).toMatchObject({ answers: 1, mentions: 3 })
  fallback = 'ok'
  await vi.advanceTimersByTimeAsync(180_000)
  expect(await readPilotActivity(sessionStore(db))).toMatchObject({ answers: 2, mentions: 3 })
  expect(db.prepare('SELECT event_id FROM pilot_answers').pluck().all().sort()).toEqual([
    'Ev1',
    'original',
  ])
  const posted = slack.replies.filter(r => r.text.includes('Fix login'))
  expect(posted.filter(r => r.threadTs === 'root')).toHaveLength(1)
  expect(posted.at(-1)?.text).toContain('I can only read')
})
