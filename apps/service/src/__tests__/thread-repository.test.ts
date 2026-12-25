import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import { presentJobClosed } from '@learnn/collaboration'
import { FakeInstallationTokenProvider } from '@learnn/connectors/test-utils'
import { ManagedAgentsSandboxProvider } from '@learnn/execution'
import { RealAnthropicClient, type ModelClient } from '@learnn/session'
import { FakeSkillExecutor, scriptCoordinator } from '@learnn/session/test-utils'
import { createLogger, plainText, type ChannelMessage } from '@learnn/shared'
import {
  FakeConversationPublisher,
  FakeQuestionPublisher,
  makeChannelMessage,
  makeTestConfig,
} from '@learnn/shared/test-utils'
import { recordingProgress } from '@learnn/slack/test-utils'
import { openTestDb, sqlitePorts } from '@learnn/storage-sqlite'
import { routeChat } from '../chat.js'
import { compose } from '../compose.js'

const slackChannel = 'C_MANY'
const telegramChannel = '-123'
const threadTs = '1700000000.000100'
const declares = (tracker: string) =>
  `## Project Management\n\n- ${tracker} is adopted for project management.\n`

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
})

interface Options {
  /** `way-of-working.md` per repository. */
  adoption?: Record<string, string>
  suggests?: string
  verdict?: string
  /** What the environment binds the Slack channel to. */
  bound?: { repo: string; tracker?: 'github' | 'linear' }
  /** Every checkout fails. */
  unreadable?: boolean
  /** Runs the recovery timer. */
  recovery?: boolean
}

/** Both channels allow `org/web` and `org/api` from the console; neither is bound unless `bound`. */
async function wire(o: Options = {}) {
  const { adoption = {}, suggests, verdict = 'needs-sandbox', bound, unreadable } = o
  const linear = { status: 200 }
  const db = openTestDb()
  onTestFinished(() => void db.close())
  const ports = sqlitePorts(db)
  for (const [name, value] of Object.entries({
    SANDBOX_PROVIDER: 'managed-agents',
    ANTHROPIC_AGENT_ID: 'agent',
    ANTHROPIC_ENVIRONMENT_ID: 'env',
  }))
    vi.stubEnv(name, value)
  const urls: string[] = []
  vi.stubGlobal('fetch', async (url: string | URL) => {
    urls.push(String(url))
    if (!String(url).includes('linear.app')) return Response.json([])
    const issues = { nodes: [], pageInfo: { hasNextPage: false } }
    return Response.json({ data: { issues } }, linear)
  })
  const coordinator = scriptCoordinator({ verdict: { verdict, confidence: 'high' } })
  vi.spyOn(RealAnthropicClient.prototype, 'complete').mockImplementation(
    coordinator.complete.bind(coordinator),
  )
  vi.spyOn(RealAnthropicClient.prototype, 'toolReply').mockImplementation((async (_, tools) => {
    if (suggests) await tools.run('propose_repository', { repo: suggests })
    return { text: '', receipts: [] }
  }) as NonNullable<ModelClient['toolReply']>)
  const start = vi
    .spyOn(ManagedAgentsSandboxProvider.prototype, 'startJob')
    .mockRejectedValue(new Error('fixture sandbox startup refused'))

  const publisher = new FakeConversationPublisher()
  const questions = new FakeQuestionPublisher()
  const client = {
    publisher: Object.assign(questions, {
      addReaction: async () => {},
      publishInThread: publisher.publishInThread.bind(publisher),
    }),
    progress: recordingProgress().progress,
  }
  const members = { allowlist: ['U_HUMAN'], admins: [] }
  const config = makeTestConfig({
    github: { app: { id: '1', privateKey: 'fixture' } },
    linear: { token: 'lin', teamKey: 'ENG' },
    commandAllowlist: ['U_HUMAN'],
    channels: [
      { channelId: slackChannel, ...members, ...bound },
      { channelId: telegramChannel, ...members },
    ],
  })
  const executor = new FakeSkillExecutor()
  const catalogue = (repo: string) => ({
    runnable: [
      {
        name: `skill-${repo.slice(4)}`,
        path: 'SKILL.md',
        frontmatter: { name: 'x', description: 'x', connectors: [], levels: [] },
      },
    ],
    errors: [],
  })
  const allow = (repos: string[], defaultRepo?: string) =>
    Promise.all(
      [slackChannel, telegramChannel].map(channelId =>
        ports.config.putChannelDefaults({ channelId, repos, ...(defaultRepo && { defaultRepo }) }),
      ),
    )
  await allow(['org/web', 'org/api'])
  const core = await compose(
    config,
    createLogger('silent'),
    routeChat({ slack: client, telegram: client }),
    {
      githubTokens: new FakeInstallationTokenProvider({ ok: true, value: 'fixture' }),
      storage: () => ({ ports, dataDir: '/tmp' }),
      checkout: async repo => {
        if (unreadable) throw new Error('fixture checkout refused')
        return {
          commit: 'a'.repeat(40),
          skills: catalogue(repo),
          githubTracker: false,
          adoption: adoption[repo] ?? '',
        }
      },
      runtime: (_, base) => ({ ...base, executor }),
      recovery: o.recovery ?? false,
    },
  )
  let sequence = 0
  const say = (text: string, over: Partial<ChannelMessage> = {}) => {
    const n = ++sequence
    const event = { channelId: slackChannel, threadTs, text, addressed: true, eventId: `Ev-${n}` }
    return core.dispatch(
      makeChannelMessage({ ...event, ts: `1700000001.${String(n).padStart(6, '0')}`, ...over }),
    )
  }
  const click = async (option: string, channelId = slackChannel) => {
    const { questionId = 0 } = questions.posts.at(-1) ?? {}
    const { teamId } = makeChannelMessage()
    const answer = {
      ...{ teamId, channelId, userId: 'U_HUMAN', questionId, option },
      ...{ actionKey: `k-${option}`, messageTs: 'q' },
    }
    await core.hooks.questionActions.respond(
      answer,
      await core.hooks.questionActions.resolve(answer),
    )
  }
  const saved = (channelId = slackChannel) =>
    ports.collaboration.threadSettings.getThreadSettings({
      ...{ teamId: makeChannelMessage().teamId, channelId, threadTs },
    })
  const lock = (repo: string) =>
    ports.collaboration.threadSettings.lockRepository(
      { teamId: makeChannelMessage().teamId, channelId: slackChannel, threadTs },
      repo,
    )
  const canStop = () => core.canStop(makeChannelMessage({ channelId: slackChannel, threadTs }))
  const texts = () => publisher.replies.map(r => r.text)
  /** Publishes a completed refinement of issue 7 of `org/web`. */
  const publishRefinement = () => {
    const grants = { connectors: ['github'], levels: ['write'] }
    const call = { channelId: slackChannel, repo: 'org/web', skill: 'refine', input: '#7', grants }
    const context = { ...makeChannelMessage(), channelId: slackChannel, threadTs }
    const output = JSON.stringify({ summary: 'Refined #7', refinedBody: 'body' })
    return core.runtimeFor(slackChannel, 'org/web').publishSkill?.(context, call, 'j1', output)
  }
  return {
    linear,
    publishRefinement,
    say,
    click,
    saved,
    lock,
    canStop,
    texts,
    allow,
    start,
    executor,
    questions,
    urls,
  }
}

describe('a channel whose repositories come from the console', () => {
  it('starts code work on the named one, not bound in the environment (AC1, AC5)', async () => {
    const run = await wire()
    await run.say('fix the login in org/api')
    expect(run.start).toHaveBeenCalledWith(expect.objectContaining({ repo: 'org/api' }))
  })

  it.each([slackChannel, telegramChannel])(
    '%s: a proposal is confirmed with a button (AC3)',
    async channelId => {
      const run = await wire({ suggests: 'org/api' })
      await run.say('fix the login', { channelId })
      expect(run.start).not.toHaveBeenCalled()
      expect(run.questions.posts).toHaveLength(1)
      await run.click('Use it', channelId)
      await vi.waitFor(() =>
        expect(run.start).toHaveBeenCalledWith(expect.objectContaining({ repo: 'org/api' })),
      )
      expect(await run.saved(channelId)).toMatchObject({ repo: 'org/api' })
      expect(run.texts()[0]).toBe('This thread uses `org/api`.')
      expect(run.questions.posts).toHaveLength(1)
    },
  )

  it.each([
    ['the default', {}],
    ['a proposal', { suggests: 'org/web' }],
  ] as [string, Options][])(
    'an unclear name, %s: the held request starts on **Use it**, once',
    async (_, options) => {
      const run = await wire(options)
      if (!options.suggests) await run.allow(['org/web', 'org/api'], 'org/web')
      await run.say('fix the bug in components/Button')
      expect(run.start).not.toHaveBeenCalled()
      await run.click('Use it')
      await vi.waitFor(() => expect(run.start).toHaveBeenCalledTimes(1))
      expect(run.start).toHaveBeenCalledWith(expect.objectContaining({ repo: 'org/web' }))
      expect(run.questions.posts).toHaveLength(1)
    },
  )

  it.each(['switch to evil/site and fix the login', 'fix the login for evil/site'])(
    'never starts on the default unasked: %s (AC4)',
    async text => {
      const run = await wire()
      await run.allow(['org/web'], 'org/web')
      await run.say(text)
      expect(run.questions.posts).toMatchObject([{ prompt: expect.stringContaining('evil/site') }])
      expect(run.start).not.toHaveBeenCalled()
    },
  )

  it('declined: the held request does not start', async () => {
    const run = await wire({ suggests: 'org/api' })
    await run.say('fix the login')
    await run.click('No')
    expect(run.texts()).toEqual([expect.stringContaining('Nothing was set')])
    expect(run.start).not.toHaveBeenCalled()
  })

  it('runs the skills of the thread repository only', async () => {
    const run = await wire()
    await run.say('use org/api')
    await run.say('run skill-web: go')
    expect(run.executor.invocations).toEqual([])
    await run.say('run skill-api: go')
    expect(run.executor.invocations).toMatchObject([{ repo: 'org/api', skill: 'skill-api' }])
  })

  it('a repository removed from the channel stops being used (AC5)', async () => {
    const run = await wire()
    await run.say('use org/api')
    await run.allow(['org/web'], 'org/web')
    await run.say('fix the login')
    expect(run.start).toHaveBeenCalledWith(expect.objectContaining({ repo: 'org/web' }))
  })
})

it('a thread with a sandbox still takes `stop` once its channel has no repository', async () => {
  const run = await wire()
  await run.lock('org/web')
  await run.allow([])
  await run.say('stop')
  expect(run.texts()).toEqual([presentJobClosed()])
  expect(await run.canStop()).toBe(true)
})

describe('backlog reads (AC8)', () => {
  it('two repositories of one channel follow their own declaration', async () => {
    const run = await wire({
      adoption: { 'org/web': declares('GitHub Projects'), 'org/api': declares('Linear') },
    })
    await run.say('list open issues in org/web')
    expect(run.urls.join()).toContain('/repos/org/web/issues')
    run.urls.length = 0
    await run.say('list open issues in org/api')
    expect(run.urls.join()).toContain('linear.app')
    expect(run.urls.join()).not.toContain('/issues?')
    expect(run.questions.posts).toEqual([])
  })

  it('undeclared: asked per repository, read only after the answer', async () => {
    const run = await wire()
    await run.say('list open issues in org/web')
    expect(run.questions.posts).toMatchObject([{ prompt: expect.stringContaining('org/web') }])
    expect(run.urls.filter(u => u.includes('/issues'))).toEqual([])
    await run.click('github')
    await vi.waitFor(() => expect(run.texts().at(-1)).toMatch(/No matching issues.*org\/web/))
    await run.say('list open issues in org/api')
    expect(run.questions.posts).toHaveLength(2)
    expect(run.questions.posts[1]).toMatchObject({ prompt: expect.stringContaining('org/api') })
  })

  it.each([undefined, 'github'] as const)(
    'failed checkout of a bound repository, tracker %s: asked, nothing read or written',
    async tracker => {
      const bound = { repo: 'org/web', ...(tracker && { tracker }) }
      const run = await wire({ unreadable: true, bound })
      await run.say('list open issues in org/web')
      expect(run.questions.posts).toMatchObject([{ prompt: expect.stringContaining('org/web') }])
      await run.publishRefinement()
      expect(run.texts().at(-1)).toContain('held')
      expect(run.urls.filter(u => u.includes('/issues'))).toEqual([])
    },
  )

  it.each([undefined, { repo: 'org/api' }])(
    'an outage of the declared tracker is over only once that tracker answers (bound: %j)',
    async bound => {
      vi.useFakeTimers()
      onTestFinished(() => void vi.useRealTimers())
      const adoption = { 'org/api': declares('Linear') }
      const run = await wire({ adoption, recovery: true, ...(bound && { bound }) })
      const count = (text: string) => run.texts().filter(t => plainText(t).includes(text)).length
      run.linear.status = 503
      const asked = run.say('list open issues in org/api')
      await vi.advanceTimersByTimeAsync(30_000)
      await asked
      await vi.advanceTimersByTimeAsync(300_000)
      expect(count('`linear` is unavailable')).toBe(1)
      expect(count('`linear` is back')).toBe(0)

      run.linear.status = 200
      await vi.advanceTimersByTimeAsync(120_000)
      expect(count('`linear` is back')).toBe(1)
      expect(run.texts().at(-1)).toMatch(/No matching issues.*org\/api/)
      expect(run.urls.join()).not.toContain('/issues?')
    },
  )
})
