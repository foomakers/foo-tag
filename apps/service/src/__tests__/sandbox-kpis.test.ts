import { createHash } from 'node:crypto'
import { type ProgressTarget } from '@learnn/collaboration'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { readPilotActivity, readTimings } from '@learnn/session'
import { FakeAnthropicClient } from '@learnn/session/test-utils'
import { type ChannelMessage, type ThreadReply } from '@learnn/shared'
import { collaborationReads, type Db, sessionStore } from '@learnn/storage-sqlite'

const readCollaborativeRefinements = (db: Db) => collaborationReads(db).collaborativeRefinements()

// Mock exception: importing main constructs its own coordinator. Substitute only
// the client constructor so the real triage path runs without a model call.
let verdict: string
const coordinator = new FakeAnthropicClient(() => verdict)
vi.mock('@learnn/session', async importOriginal => ({
  ...(await importOriginal<typeof import('@learnn/session')>()),
  RealAnthropicClient: class {
    complete = coordinator.complete.bind(coordinator)
  },
}))

let db: Db
let dispatch: (event: ChannelMessage) => Promise<void>
const replies: ThreadReply[] = []
const progress: ThreadReply[] = []
const sessions: unknown[] = []
let output = 'done'
let tracker = 'GitHub Projects'
let emptyTree = false
let headStatus = 200
let manifestMs = 0
let writeStatus = 200
let wrongIssue = false
const patches: unknown[] = []
const adoption = '.pair/adoption/tech/way-of-working.md'
const commit = 'a'.repeat(40)
const manifest = '.agents/skills/refine/SKILL.md'

// Mock exception: main owns a private SQLite connection. Capture that same
// handle for assertions and teardown while retaining the real migrations.
vi.mock('@learnn/storage-sqlite', async importOriginal => {
  const shared = await importOriginal<typeof import('@learnn/storage-sqlite')>()
  return { ...shared, openDb: () => (db = shared.openDb(':memory:')) }
})

// Mock exception: main starts Socket Mode on import. Intercept app creation
// to deliver events to the production callback without connecting to Slack.
vi.mock('@learnn/slack', async importOriginal => ({
  ...(await importOriginal<typeof import('@learnn/slack')>()),
  createSlackApp: (deps: { process: typeof dispatch }) => {
    dispatch = deps.process
    return {
      app: { start: async () => {} },
      publisher: {
        publishInThread: async (reply: ThreadReply) => {
          // Every run of this channel first announces its default repository (#161).
          if (!reply.text.includes('default repository')) replies.push(reply)
        },
      },
      progress: {
        open: async (target: ProgressTarget, text: string) => {
          progress.push({ ...target, text })
          return 'anchor'
        },
        update: async () => {},
      },
    }
  },
}))

async function transport(url: string, init?: RequestInit) {
  if (url.endsWith('/o/r/commits/HEAD'))
    return Response.json({ sha: commit }, { status: headStatus })
  if (url.endsWith('/contents/' + manifest + '?ref=' + commit)) {
    vi.setSystemTime(Date.now() + manifestMs)
    return Response.json({
      encoding: 'base64',
      content: Buffer.from(
        '---\nname: refine\ndescription: refine a story\nconnectors: [github]\nlevels: [write]\n---\n',
      ).toString('base64'),
    })
  }
  if (url.endsWith('/contents/' + adoption + '?ref=' + commit))
    return Response.json({
      encoding: 'base64',
      content: Buffer.from(
        '## Project Management\n\n- ' + tracker + ' is adopted for project management.',
      ).toString('base64'),
    })
  if (url.includes('/repos/o/r/issues/')) return issueResponse(url, init)
  return sessionResponse(url, init)
}

async function gitRunner(args: string[]) {
  const ok = (stdout: string) => ({ stdout, stderr: '', exitCode: 0 })
  if (headStatus !== 200) return { stdout: '', stderr: 'unavailable', exitCode: 1 }
  if (args[0] === 'remote') return ok('https://github.com/o/r.git')
  if (args[0] === 'rev-parse') return ok(commit)
  if (args[0] === 'ls-tree') return ok(emptyTree ? '' : `100644 blob b1\t${manifest}\0`)
  if (args[0] === 'cat-file') {
    vi.setSystemTime(Date.now() + manifestMs)
    return ok(
      '---\nname: refine\ndescription: refine a story\nconnectors: [github]\nlevels: [write]\n---\n',
    )
  }
  if (args[0] === 'show')
    return ok('## Project Management\n\n- ' + tracker + ' is adopted for project management.')
  return { stdout: '', stderr: 'unsupported', exitCode: 1 }
}

const routes: string[] = []
const interrupts: string[] = []
const messages: string[] = []
let history: unknown[] = []
const streamHolds: Promise<void>[] = []
let failingRoute = ''

function sessionResponse(url: string, init: RequestInit = {}) {
  const path = new URL(url).pathname
  const route = init.method + ' ' + path
  routes.push(route)
  if (route === failingRoute) {
    failingRoute = ''
    return Response.json({ error: 'private' }, { status: 503 })
  }
  if (init.method === 'GET' && path.endsWith('/events')) {
    if (url.includes('/events?')) return Response.json({ data: history, next_page: null })
    return cleanCapture(messages.at(-1)!)
  }
  return respondToSession(route, path, init)
}

function cleanCapture(prompt: string) {
  const command = prompt.slice(prompt.indexOf('\n\n') + 2)
  const digest = createHash('sha256').digest('hex')
  return Response.json({
    data: [
      { type: 'user.message', content: [{ type: 'text', text: prompt }] },
      { type: 'agent.tool_use', id: 'capture', name: 'bash', input: { command } },
      {
        type: 'agent.tool_result',
        tool_use_id: 'capture',
        is_error: false,
        content: [{ type: 'text', text: digest }],
      },
      { type: 'session.status_idle', id: 'done', stop_reason: { type: 'end_turn' } },
    ],
  })
}

function respondToSession(route: string, path: string, init: RequestInit) {
  if (route === 'POST /v1/sessions') {
    sessions.push(JSON.parse(String(init?.body)))
    return Response.json({ id: 'job-' + sessions.length })
  }
  if (path.endsWith('/events/stream')) return eventStream()
  if (init.method === 'POST' && path.endsWith('/events')) {
    const [event] = JSON.parse(String(init.body)).events
    if (event.type === 'user.interrupt') interrupts.push(path)
    if (event.type === 'user.message') messages.push(event.content[0].text)
    return Response.json({ data: [] })
  }
  throw new Error('Unexpected request ' + url)
}

function eventStream() {
  const frames = [
    { type: 'session.status_running' },
    { type: 'agent.message', content: [{ type: 'text', text: output }] },
    { type: 'session.status_idle', stop_reason: { type: 'end_turn' } },
  ]
  const hold = streamHolds.shift()
  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      if (hold) await hold
      for (const frame of frames)
        controller.enqueue(
          new TextEncoder().encode(
            'event: ' + frame.type + '\r\ndata: ' + JSON.stringify(frame) + '\r\n\r\n',
          ),
        )
      controller.close()
    },
  })
  return new Response(stream, { headers: { 'Content-Type': 'text/event-stream' } })
}

beforeEach(async () => {
  vi.useFakeTimers()
  vi.resetModules()
  replies.length = sessions.length = routes.length = messages.length = 0
  history = []
  streamHolds.length = 0
  failingRoute = ''
  interrupts.length = 0
  output = 'done'
  writeStatus = headStatus = 200
  emptyTree = false
  manifestMs = 0
  tracker = 'GitHub Projects'
  wrongIssue = false
  patches.length = 0
  for (const [key, value] of Object.entries({
    SLACK_BOT_TOKEN: 'x',
    SLACK_APP_TOKEN: 'x',
    SLACK_SIGNING_SECRET: 'x',
    SLACK_BOT_USER_ID: 'UB',
    SLACK_BOT_NAME: 'Learnn',
    ANTHROPIC_API_KEY: 'x',
    ANTHROPIC_AGENT_ID: 'agent_Test',
    ANTHROPIC_ENVIRONMENT_ID: 'env_Test',
    ANTHROPIC_GITHUB_READ_TOKEN: 'clone-grant',
    ANTHROPIC_MODEL: 'm',
    FOO_TAG_CHANNEL_ID: 'C1',
    FOO_TAG_ALLOWLIST: 'U1',
    FOO_TAG_ADMINS: 'U2',
    COMMAND_ALLOWLIST: 'U1,U2',
    FOO_TAG_REPO: 'o/r',
    GITHUB_ISSUES_WRITE_TOKEN: 'write-only-fixture',
    DB_PATH: ':memory:',
    SANDBOX_PROVIDER: 'managed-agents',
    // Host-independent: macOS `freemem` counts only free pages, so a loaded host refuses admission.
    ADMISSION_MIN_DISK_BYTES: '1',
    ADMISSION_MIN_MEMORY_BYTES: '1',
  }))
    vi.stubEnv(key, value)
  vi.stubGlobal('fetch', transport)
  // The bound checkout is the skill source; the fake mirrors the scenario switches below.
  vi.doMock('@learnn/execution', async original => ({
    ...(await original<typeof import('@learnn/execution')>()),
    nodeGitRunner: gitRunner,
  }))
  verdict = '{"verdict":"needs-sandbox","confidence":"high"}'
  coordinator.prompts.length = progress.length = 0
  await import('../main.js')
})

afterEach(() => {
  db.close()
  vi.useRealTimers()
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
})

function say(text: string, eventId = 'E1', userId = 'U1', threadTs = '1700000000.0') {
  return dispatch({
    eventId,
    teamId: 'T1',
    channelId: 'C1',
    userId,
    text: '' + text,
    // One Slack message per event: the same timestamp would be a retry of the same message.
    ts: '1700000000.' + (100 + [...eventId].reduce((sum, char) => sum + char.charCodeAt(0), 0)),
    threadTs,
  })
}

it('runs a validated repository skill at the recorded commit and counts it once', async () => {
  await say('run refine: #7')
  await say('run refine: #7')
  expect(await readPilotActivity(sessionStore(db))).toEqual({
    jobs: 1,
    skills: 1,
    mentions: 1,
    answers: 0,
  })
  expect(sessions).toEqual([
    {
      agent: expect.objectContaining({ id: 'agent_Test' }),
      environment_id: 'env_Test',
      resources: [
        {
          type: 'github_repository',
          url: 'https://github.com/o/r',
          checkout: { type: 'commit', sha: commit },
          authorization_token: 'clone-grant',
        },
      ],
    },
  ])
  expect(routes).toEqual([
    'POST /v1/sessions',
    'GET /v1/sessions/job-1/events/stream',
    'GET /v1/sessions/job-1/events',
    'POST /v1/sessions/job-1/events',
    'POST /v1/sessions/job-1/events',
    'POST /v1/sessions/job-1/events',
    'GET /v1/sessions/job-1/events',
  ])
  // The work prompt and its input are followed by one capture turn.
  expect(messages).toHaveLength(3)
  expect(messages[1]).toContain('#7')
  expect(messages[2]).toContain('/mnt/session/outputs/')
  expect((await readTimings(sessionStore(db))).map(t => t.kind)).toContain('ready')
  expect(replies[0]?.text).toContain('done')
  expect(coordinator.prompts).toEqual([])
})

it('streams a triaged sandbox run and measures first visible progress', async () => {
  await say('fix the build')
  expect(messages).toEqual(['fix the build'])
  expect(await readPilotActivity(sessionStore(db))).toMatchObject({
    jobs: 1,
    skills: 0,
    answers: 0,
  })
  expect((await readTimings(sessionStore(db))).map(t => t.kind)).toEqual(['ready', 'progress'])
  expect(progress).toEqual([
    { channelId: 'C1', threadTs: '1700000000.0', text: 'Starting sandbox session…' },
  ])
})

it('defers uncertain triage and refuses unknown skills without opening a session', async () => {
  verdict = 'invalid'
  await say('something')
  await say('run missing: #7', 'E2')
  expect(sessions).toEqual([])
  expect(await readTimings(sessionStore(db))).toEqual([])
  expect(replies).toHaveLength(2)
})

const proposal = JSON.stringify({ summary: 'ready for review', refinedBody: 'refined' })

it('publishes the verified update in the originating workspace and counts the thread once', async () => {
  await say('status')
  output = proposal
  await say('run refine: #7', 'E2', 'U2')
  expect(patches).toEqual([
    {
      body: { body: 'refined' },
      auth: 'Bearer write-only-fixture',
      row: { status: 'started' },
    },
  ])
  expect(await readCollaborativeRefinements(db)).toBe(1)
  expect(replies.at(-1)?.text).toContain('https://github.com/o/r/issues/7')
  expect(replies.at(-1)?.text).toContain('ready for review')
  expect(db.prepare('SELECT verified FROM manifests WHERE run_id = ?').pluck().get('job-1')).toBe(1)
  expect(JSON.stringify(sessions)).not.toContain('write-only-fixture')
  await say('run refine: #8', 'E3', 'U2')
  expect(await readCollaborativeRefinements(db)).toBe(1)
})

it('rejects stale, uncertain and unrelated tracker evidence for the same thread', async () => {
  output = proposal
  await say('run refine: #7')
  await say('run refine: #7', 'E2', 'U2')
  writeStatus = 503
  await say('run refine: #8', 'E3', 'U2')
  writeStatus = 200
  wrongIssue = true
  await say('run refine: #9', 'E4', 'U2')
  expect(patches).toHaveLength(3)
  expect(await readCollaborativeRefinements(db)).toBe(0)
  expect(
    replies
      .slice(1)
      .map(r => r.text)
      .join(' '),
  ).not.toContain('github.com')
  expect(db.prepare('SELECT status FROM operation_keys ORDER BY rowid').pluck().all()).toEqual([
    'done',
    'started',
    'started',
  ])
})

it('never treats plain output, an ambiguous target or a different tracker as a write request', async () => {
  await say('run refine: #7')
  output = proposal
  await say('run refine: #7 and #8', 'E2')
  expect(patches).toEqual([])
})

// The bound checkout is read once per process, so the tracker is fixed before the first run.
it('never treats a different tracker as a write request', async () => {
  tracker = 'Linear'
  output = proposal
  await say('run refine: #9')
  expect(patches).toEqual([])
})

it.each(['run refine: #7', 'fix the build'])(
  'denies %s before registration and execution',
  async text => {
    await say(text, 'ED', 'U3')
    expect(db.prepare('SELECT count(*) FROM inputs').pluck().get()).toBe(0)
    expect(sessions).toEqual([])
    expect(coordinator.prompts).toEqual([])
    expect(replies[0]?.text).toMatch(/accesso/i)
  },
)

it('denies cross-channel grants and an unavailable policy', async () => {
  db.exec("INSERT INTO allowlist VALUES ('C2','U3',1,0)")
  await say('fix the build', 'E3', 'U3')
  db.exec('DROP TABLE allowlist')
  await say('run refine: #7')
  expect((await readPilotActivity(sessionStore(db))).mentions).toBe(0)
  expect(replies).toHaveLength(2)
  expect(sessions).toEqual([])
})

function issueResponse(url: string, init?: RequestInit) {
  const number = Number(url.split('/').at(-1))
  const issue = {
    number,
    html_url: 'https://github.com/o/r/issues/' + number,
    state: 'open',
    body: 'old',
  }
  if (init?.method !== 'PATCH') return Response.json(issue)
  patches.push({
    body: JSON.parse(String(init.body)),
    auth: new Headers(init.headers).get('authorization'),
    row: db.prepare('SELECT status FROM operation_keys ORDER BY rowid DESC LIMIT 1').get(),
  })
  return Response.json(
    { ...issue, body: 'refined', number: wrongIssue ? 99 : number },
    { status: writeStatus },
  )
}

it('blocks prompts on repository setup errors and keeps the write grant out of the mount', async () => {
  vi.stubEnv('ANTHROPIC_GITHUB_READ_TOKEN', 'write-only-fixture')
  history = [{ type: 'session.error', error: { type: 'repository_clone_error' } }]
  await say('run refine: #7')
  expect(sessions).toHaveLength(1)
  expect(JSON.stringify(sessions)).not.toContain('write-only-fixture')
  expect(messages).toEqual([])
  expect((await readPilotActivity(sessionStore(db))).jobs).toBe(0)
  expect(await readTimings(sessionStore(db))).toEqual([])
})

it.each(['POST /v1/sessions', 'POST /v1/sessions/job-1/events'])(
  'settles the lease after a 503 from %s',
  async route => {
    failingRoute = route
    await say('run refine: #7')
    await say('run refine: #7')
    expect(replies).toHaveLength(1)
    expect(replies[0]?.text).toMatch(/try again/i)
    expect(replies[0]?.text).not.toContain('private')
    expect(db.prepare('SELECT state FROM inputs').pluck().all()).toEqual(['completed'])
    expect(await readPilotActivity(sessionStore(db))).toMatchObject({
      jobs: 0,
      answers: 0,
      mentions: 1,
    })
    if (route.endsWith('/events')) expect(interrupts).toEqual(['/v1/sessions/job-1/events'])
    await say('run refine: #7', 'E2')
    expect((await readPilotActivity(sessionStore(db))).jobs).toBe(1)
  },
)

it('counts only successful skill listings, including a real empty tree', async () => {
  headStatus = 503
  await say('skills')
  expect(await readPilotActivity(sessionStore(db))).toMatchObject({ mentions: 1, answers: 0 })
  expect(replies[0]?.text).toMatch(/no runnable skills/i)
  headStatus = 200
  await say('skills', 'E2')
  expect(replies[1]?.text).toContain('refine')
  expect(await readPilotActivity(sessionStore(db))).toMatchObject({ mentions: 2, answers: 1 })
  expect(sessions).toEqual([])
})

it('counts a skill listing of a real empty tree', async () => {
  emptyTree = true
  await say('skills')
  expect(replies[0]?.text).toMatch(/no runnable skills/i)
  expect(await readPilotActivity(sessionStore(db))).toMatchObject({ mentions: 1, answers: 1 })
})

it('credits only the originating run when identical refinements overlap across threads', async () => {
  const other = '1700000001.0'
  await say('status')
  await say('status', 'E2', 'U1', other)
  output = proposal
  const hold = Promise.withResolvers<void>()
  streamHolds.push(hold.promise)
  const slow = say('run refine: #7', 'E3', 'U2')
  await vi.advanceTimersByTimeAsync(0)
  expect(sessions).toHaveLength(1)
  await say('run refine: #7', 'E4', 'U2', other)
  hold.resolve()
  await slow
  expect(patches).toHaveLength(1)
  expect(db.prepare('SELECT run_id FROM operation_keys').pluck().all()).toEqual(['job-2'])
  expect(await readCollaborativeRefinements(db)).toBe(1)
  expect(replies.filter(r => r.text.includes('github.com')).map(r => r.threadTs)).toEqual([other])
})

it('issues a receipt for a retry only after a definite rejection', async () => {
  output = proposal
  writeStatus = 403
  await say('run refine: #7')
  writeStatus = 200
  await say('run refine: #7', 'E2', 'U2')
  expect(patches).toHaveLength(2)
  expect(db.prepare('SELECT run_id, status FROM operation_keys').all()).toEqual([
    { run_id: 'job-2', status: 'done' },
  ])
  expect(await readCollaborativeRefinements(db)).toBe(1)
})

it('includes repository preparation in the skill ready sample; triaged runs only pin HEAD', async () => {
  manifestMs = 65000
  await say('run refine: #7')
  await say('fix the build', 'E2')
  expect(await readTimings(sessionStore(db))).toEqual([
    { kind: 'ready', ms: 65000 },
    { kind: 'ready', ms: 0 },
    { kind: 'progress', ms: 0 },
  ])
})

/** Each concurrent job needs its own thread: a thread runs one job at a time. */
const thread = (i: number) => '1700000100.' + i

it.each(['run refine: #7', 'fix the build'])(
  'queues %s behind four jobs across both routes',
  async fifth => {
    const holds = Array.from({ length: 4 }, () => Promise.withResolvers<void>())
    streamHolds.push(...holds.map(h => h.promise))
    const jobs = ['run refine: #7', 'fix code', 'run refine: #8', 'change code'].map((text, i) =>
      say(text, 'J' + i, 'U1', thread(i)),
    )
    await vi.advanceTimersByTimeAsync(0)
    expect(sessions).toHaveLength(4)
    jobs.push(say(fifth, 'J4', 'U1', thread(4)))
    await vi.advanceTimersByTimeAsync(0)
    const whileBusy = sessions.length
    await say('status', 'S')
    await say('skills', 'L')
    expect((await readPilotActivity(sessionStore(db))).answers).toBe(2)
    holds[0]!.resolve()
    await vi.advanceTimersByTimeAsync(0)
    expect(sessions).toHaveLength(5)
    for (const hold of holds) hold.resolve()
    await Promise.all(jobs)
    expect(whileBusy).toBe(4)
    expect((await readPilotActivity(sessionStore(db))).jobs).toBe(5)
  },
)

it('releases the waiting slot after a failed launch and checks queued grants again', async () => {
  const hold = Promise.withResolvers<void>()
  streamHolds.push(hold.promise, hold.promise, hold.promise)
  const jobs = ['fix one', 'fix two', 'fix three'].map((text, i) =>
    say(text, 'H' + i, 'U1', thread(i)),
  )
  await vi.advanceTimersByTimeAsync(0)
  failingRoute = 'POST /v1/sessions'
  await say('run refine: #7', 'J4', 'U1', thread(3))
  streamHolds.push(hold.promise)
  jobs.push(say('run refine: #8', 'J5', 'U1', thread(4)))
  await vi.advanceTimersByTimeAsync(0)
  expect(sessions).toHaveLength(4)
  jobs.push(say('fix five', 'J6', 'U2', thread(5)))
  await vi.advanceTimersByTimeAsync(0)
  db.exec("DELETE FROM allowlist WHERE slack_user_id = 'U2'")
  hold.resolve()
  await Promise.all(jobs)
  expect(sessions).toHaveLength(4)
  expect(replies.some(reply => /accesso/i.test(reply.text))).toBe(true)
})
