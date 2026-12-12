import { readCollaborativeRefinements } from '@learnn/collaboration'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { Db } from '@learnn/shared'
import type { SlackMessageEvent, ThreadReply } from '@learnn/slack'
import { readPilotActivity, readTimings } from '@learnn/session'

const complete = vi.hoisted(() => vi.fn())
vi.mock('@learnn/session', async importOriginal => ({
  ...(await importOriginal<typeof import('@learnn/session')>()),
  RealAnthropicClient: class {
    complete = complete
  },
}))

let db: Db
let dispatch: (event: SlackMessageEvent) => Promise<void>
const replies: ThreadReply[] = []
const open = vi.fn(async () => 'anchor')
const update = vi.fn()
const sessions: unknown[] = []
let output = 'done'
let tracker = 'GitHub Projects'
let writeStatus = 200
let wrongIssue = false
const patches: unknown[] = []
const adoption = '.pair/adoption/tech/way-of-working.md'
const commit = 'a'.repeat(40)
const manifest = '.agents/skills/refine/SKILL.md'

vi.mock('@learnn/shared', async importOriginal => {
  const shared = await importOriginal<typeof import('@learnn/shared')>()
  return { ...shared, openDb: () => (db = shared.openDb(':memory:')) }
})

vi.mock('@learnn/slack', async importOriginal => ({
  ...(await importOriginal<typeof import('@learnn/slack')>()),
  createSlackApp: (deps: { process: typeof dispatch }) => {
    dispatch = deps.process
    return {
      app: { start: async () => {} },
      publisher: { publishInThread: async (reply: ThreadReply) => replies.push(reply) },
      progress: { open, update },
    }
  },
}))

async function transport(url: string, init?: RequestInit) {
  if (url.endsWith('/o/r/commits/HEAD')) return Response.json({ sha: commit })
  if (url.endsWith('/git/trees/' + commit + '?recursive=1'))
    return Response.json({
      truncated: false,
      tree: [manifest, adoption].map(path => ({ path, mode: '100644', type: 'blob' })),
    })
  if (url.endsWith('/contents/' + manifest + '?ref=' + commit))
    return Response.json({
      encoding: 'base64',
      content: Buffer.from(
        '---\nname: refine\ndescription: refine a story\nconnectors: [github]\nlevels: [write]\n---\n',
      ).toString('base64'),
    })
  if (url.endsWith('/contents/' + adoption + '?ref=' + commit))
    return Response.json({
      encoding: 'base64',
      content: Buffer.from(
        '## Project Management\n\n- ' + tracker + ' is adopted for project management.',
      ).toString('base64'),
    })
  if (url.includes('/repos/o/r/issues/')) return issueResponse(url, init)
  if (url.endsWith('/agent_sessions')) {
    sessions.push(JSON.parse(String(init?.body)))
    return Response.json({ id: 'job-' + sessions.length })
  }
  if (url.endsWith('/input')) {
    return Response.json({})
  }
  if (url.endsWith('/events'))
    return new Response(
      'data: {"type":"session.started"}\n' +
        'data: ' +
        JSON.stringify({ type: 'session.output', text: output }) +
        '\n' +
        'data: {"type":"session.completed"}\n',
    )
  throw new Error('Unexpected request ' + url)
}

beforeEach(async () => {
  vi.useFakeTimers()
  vi.resetModules()
  replies.length = sessions.length = 0
  output = 'done'
  writeStatus = 200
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
    ANTHROPIC_MODEL: 'm',
    LEARNN_TAG_CHANNEL_ID: 'C1',
    LEARNN_TAG_ALLOWLIST: 'U1',
    LEARNN_TAG_ADMINS: 'U2',
    LEARNN_TAG_REPO: 'o/r',
    GITHUB_ISSUES_WRITE_TOKEN: 'write-only-fixture',
    DB_PATH: ':memory:',
    SANDBOX_PROVIDER: 'managed-agents',
  }))
    vi.stubEnv(key, value)
  vi.stubGlobal('fetch', transport)
  complete.mockResolvedValue('{"verdict":"needs-sandbox","confidence":"high"}')
  await import('../main.js')
})

afterEach(() => {
  db.close()
  vi.restoreAllMocks()
  vi.clearAllMocks()
  vi.useRealTimers()
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
})

function say(text: string, eventId = 'E1', userId = 'U1') {
  return dispatch({
    eventId,
    teamId: 'T1',
    channelId: 'C1',
    userId,
    text: '<@UB> ' + text,
    ts: '1700000000.1',
    threadTs: '1700000000.0',
  })
}

it('runs a validated repository skill at the recorded commit and counts it once', async () => {
  await say('run refine: #7')
  await say('run refine: #7')
  expect(readPilotActivity(db)).toEqual({ jobs: 1, skills: 1, mentions: 1, answers: 0 })
  expect(sessions).toMatchObject([
    { environment: { repo: 'o/r', commit }, agent: { skills: [manifest] } },
  ])
  expect(readTimings(db).map(t => t.kind)).toContain('ready')
  expect(replies[0]?.text).toContain('done')
  expect(complete).not.toHaveBeenCalled()
})

it('streams a triaged sandbox run and measures first visible progress', async () => {
  await say('fix the build')
  expect(readPilotActivity(db)).toMatchObject({ jobs: 1, skills: 0, answers: 0 })
  expect(readTimings(db).map(t => t.kind)).toEqual(['ready', 'progress'])
  expect(open).toHaveBeenCalledWith({ channelId: 'C1', threadTs: '1700000000.0' }, 'done')
})

it('defers uncertain triage and refuses unknown skills without opening a session', async () => {
  complete.mockResolvedValue('invalid')
  await say('something')
  await say('run missing: #7', 'E2')
  expect(sessions).toEqual([])
  expect(readTimings(db)).toEqual([])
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
      row: { target: 'o/r#7', state: 'pending' },
    },
  ])
  expect(readCollaborativeRefinements(db)).toBe(1)
  expect(replies.at(-1)?.text).toContain('https://github.com/o/r/issues/7')
  expect(replies.at(-1)?.text).toContain('ready for review')
  expect(db.prepare('SELECT verified FROM manifests WHERE run_id = ?').pluck().get('job-1')).toBe(1)
  expect(JSON.stringify(sessions)).not.toContain('write-only-fixture')
  await say('run refine: #8', 'E3', 'U2')
  expect(readCollaborativeRefinements(db)).toBe(1)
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
  expect(readCollaborativeRefinements(db)).toBe(0)
  expect(
    replies
      .slice(1)
      .map(r => r.text)
      .join(' '),
  ).not.toContain('github.com')
  expect(db.prepare('SELECT state FROM external_operations ORDER BY id').pluck().all()).toEqual([
    'succeeded',
    'uncertain',
    'uncertain',
  ])
})

it('never treats plain output, an ambiguous target or a different tracker as a write request', async () => {
  await say('run refine: #7')
  output = proposal
  await say('run refine: #7 and #8', 'E2')
  tracker = 'Linear'
  await say('run refine: #9', 'E3')
  expect(patches).toEqual([])
})

it.each(['run refine: #7', 'fix the build'])(
  'denies %s before registration and execution',
  async text => {
    await say(text, 'ED', 'U3')
    expect(db.prepare('SELECT count(*) FROM inputs').pluck().get()).toBe(0)
    expect(sessions).toEqual([])
    expect(complete).not.toHaveBeenCalled()
    expect(replies[0]?.text).toMatch(/autorizzat/i)
  },
)

it('denies cross-channel grants and an unavailable policy', async () => {
  db.exec("INSERT INTO allowlist VALUES ('C2','U3',1,0)")
  await say('fix the build', 'E3', 'U3')
  db.exec('DROP TABLE allowlist')
  await say('run refine: #7')
  expect(readPilotActivity(db).mentions).toBe(0)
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
    row: db.prepare('SELECT target, state FROM external_operations ORDER BY id DESC LIMIT 1').get(),
  })
  return Response.json(
    { ...issue, body: 'refined', number: wrongIssue ? 99 : number },
    { status: writeStatus },
  )
}
