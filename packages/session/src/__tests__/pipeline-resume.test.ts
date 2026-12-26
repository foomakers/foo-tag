import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { describe, expect, it, onTestFinished, vi } from 'vitest'
import { channelRepositories, presentUnauthorized } from '@learnn/collaboration'
import { FakeGitHubBacklogApi } from '@learnn/connectors/test-utils'
import {
  DockerLifecycle,
  DockerPiSandboxProvider,
  gitWorkspace,
  SessionUnavailableError,
  type SandboxResult,
  type SandboxSnapshot,
  type StartJobRequest,
} from '@learnn/execution'
import {
  FakeDockerRuntime,
  fakeProviderProxies,
  InMemoryFakeSandboxProvider,
  InMemoryRunCapabilityStore,
} from '@learnn/execution/test-utils'
import { createLogger, sandboxProviderOf, type AgentId } from '@learnn/shared'
import {
  FakeConversationPublisher,
  makeChannelMessage,
  makeTestConfig,
  withChannels,
} from '@learnn/shared/test-utils'
import { openSqliteStorage } from '@learnn/storage-sqlite'
import { jobKey } from '../job-key.js'
import { runConversation, type ConversationRun } from '../sandbox-start.js'
import { handleMention, threadContext, type MentionPipelineDeps } from '../pipeline.js'
import type { JobState } from '../stop-resume.js'
import { FakeToolClient } from '../test-utils/index.js'

const MINUTE = 60_000
const channelId = 'C1'
const thread = { teamId: 'T1', channelId, threadTs: '9.0' }
const key = jobKey(thread)
const codeWork = { verdict: 'needs-sandbox', confidence: 'high' }

const snapshotOf = (agent: AgentId, autoStopMinutes?: number): SandboxSnapshot => ({
  ...{ environmentId: 'e1', agent, provider: 'anthropic', model: 'claude-x' },
  ...{ setupScript: '', variables: [] },
  ...(autoStopMinutes !== undefined && { autoStopMinutes }),
})

/** Every run ends at once with `did: <request>`; Managed Agents runs also leave a cursor. */
class Sandboxes extends InMemoryFakeSandboxProvider {
  readonly requests: StartJobRequest[] = []
  readonly stops: string[] = []
  /** What the next starts reject with. */
  readonly failures: Error[] = []
  during: (jobId: string) => void | Promise<void> = () => {}
  end: 'completed' | 'stopped' = 'completed'

  override async startJob(request: StartJobRequest) {
    this.requests.push(request)
    const failure = this.failures.shift()
    if (failure) throw failure
    const job = await super.startJob(request)
    setTimeout(async () => {
      await this.during(job.jobId)
      await (this.end === 'completed' ? this.complete(job.jobId) : super.stop(job.jobId))
    })
    if (request.patch && job.restored?.state === 'new-sandbox')
      return { ...job, restored: { ...job.restored, commit: request.patch.baseCommit } }
    return job
  }
  /** What a run says while it works. */
  override async *events(jobId: string) {
    for await (const event of super.events(jobId)) {
      yield event
      if (event.type === 'started') yield { type: 'output', jobId, text: 'working' } as const
    }
  }
  override async stop(jobId: string) {
    this.stops.push(jobId)
    return super.stop(jobId)
  }
  override async result(jobId: string): Promise<SandboxResult> {
    const result = await super.result(jobId)
    const n = this.requests.length
    const kept = result.kept && { cursor: `e${n}` }
    return { ...result, output: `did: work ${n}`, ...(kept && { kept }) }
  }
}

function setup(
  agent: AgentId,
  { minutes, over = {} }: { minutes?: number; over?: Partial<MentionPipelineDeps> } = {},
) {
  const { collaboration, execution: ports, integrity } = openSqliteStorage().ports
  const { threadSettings: threads, inputs } = collaboration
  const provider = new Sandboxes()
  const capabilities = new InMemoryRunCapabilityStore()
  const issued: string[] = []
  const execution = Object.assign(capabilities, {
    issue: ({ runId }: { runId: string }) => void issued.push(runId),
  })
  const publisher = new FakeConversationPublisher()
  const logger = createLogger('silent')
  const progress: string[] = []
  const chat = { down: false }
  const show = async (_: unknown, text: string) => {
    if (chat.down) throw new Error('chat down')
    progress.push(text)
    return 'progress'
  }
  const jobs = new Map<string, JobState>()
  const store = { get: (k: string) => jobs.get(k) ?? null, set: jobs.set.bind(jobs) }
  const clock = { now: 1_000_000 }
  const snapshot = snapshotOf(agent, minutes)
  const anthropic = new FakeToolClient(codeWork, [])
  const deps: MentionPipelineDeps = {
    ...withChannels(makeTestConfig({ channels: [{ channelId, allowlist: [], admins: [] }] })),
    allowlist: { isAllowed: () => true, isAdmin: () => false },
    commandAllowlist: ['U_HUMAN'],
    inputs,
    anthropic,
    publisher,
    logger,
    backlog: new FakeGitHubBacklogApi({ issues: [] }),
    jobs: store,
    execution,
    provider,
    lifecycle: { save: async () => ({ verified: true }), confirmClose: async () => {} },
    sandbox: {
      ...{ provider, jobs: store, execution, logger },
      progress: { open: show, update: async (_target, _ts, text) => void progress.push(text) },
    },
    sandboxes: { store: ports.threadSandboxes, now: () => clock.now },
    repositories: {
      ofChannel: async () =>
        channelRepositories(
          { channelId },
          { channelId, repos: ['org/web'], defaultRepo: 'org/web' },
        ),
      threads,
      ask: async () => {},
    },
    planStart: async () => ({ ok: true, provider: sandboxProviderOf[agent], snapshot }),
    ...over,
  }
  let n = 0
  const say = (text: string) =>
    handleMention(
      deps,
      makeChannelMessage({
        ...{ channelId, threadTs: thread.threadTs, text, addressed: true, userId: 'U_HUMAN' },
        eventId: `Ev-${++n}`,
        ts: `9.00000${n}`,
      }),
    )
  const said = () =>
    [...publisher.replies.map(r => r.text), ...progress].join('\n').replace(/[\u2062\u2063]/g, '')
  const record = () => ports.threadSandboxes.get(key)
  return {
    ...{ say, said, provider, issued, clock, record, progress, jobs, snapshot, chat },
    anthropic,
    ports,
    integrity,
    deps,
  }
}

describe('restore a named patch', () => {
  const patch = { name: 'web-20261225-abcdef123456', baseCommit: 'beef'.repeat(10) }
  const command = `restore ${patch.name}`
  const repo = 'org/web'
  const other = 'org/other'
  const channel = (repos: string[]) => ({ allowed: repos, defaultRepo: other })

  const zeroIdle = ['pi', 'no environment', 'claude-code'] as const
  it.each(zeroIdle)('restores once at zero idle minutes with %s', async mode => {
    const root = mkdtempSync(join(tmpdir(), 'pi-restore-'))
    onTestFinished(() => rmSync(root, { recursive: true, force: true }))
    const git = (...args: string[]) =>
      execFileSync('git', args, {
        cwd: root,
        encoding: 'utf8',
        env: { PATH: process.env.PATH, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' },
      }).trim()
    git('init', '-q', '--template=')
    writeFileSync(join(root, 'edit'), 'base')
    git('add', 'edit')
    git('-c', 'user.name=Test', '-c', 'user.email=test@example.org', 'commit', '-qm', 'base')
    const commit = git('rev-parse', 'HEAD')
    const clone = gitWorkspace({ root, cloneUrl: () => pathToFileURL(root).href })
    const claude = mode === 'claude-code'
    const { say, ports, integrity, deps } = claude ? setup(mode) : setup('pi', { minutes: 0 })
    if (mode === 'no environment')
      deps.planStart = async () => ({ ok: true, provider: 'docker-pi' })
    const runtime = new FakeDockerRuntime()
    const names: string[] = []
    const objects = new Map<string, string>()
    let workspace: string
    const provider = new DockerPiSandboxProvider({
      ...fakeProviderProxies(),
      agents: {
        getAgent: async () => ({
          id: 'claude-code',
          state: 'active',
          default: false,
          image: 'foo-claude-code:2.1.358',
        }),
      },
      lifecycle: new DockerLifecycle(runtime),
      image: 'learnn/pi:1.4.0',
      resolveMount: async () => ({ commit, skills: [] }),
      prepareWorkspace: async (repo, sha) => (workspace = await clone(repo, sha)),
      patches: {
        ...{ patches: ports.patches, integrity, maxBytes: 4096, retentionDays: 7 },
        store: {
          put: async (key, body) => void objects.set(key, body),
          get: async key => objects.get(key),
        },
        report: async (_, outcome) => {
          if (outcome.status === 'saved') names.push(outcome.name)
        },
      },
    })
    const mounted: string[] = []
    const start = provider.startJob.bind(provider)
    provider.startJob = async request => {
      const job = await start(request)
      const file = join(workspace, 'edit')
      mounted.push(readFileSync(file, 'utf8'))
      if (mounted.length === 1) writeFileSync(file, 'unsaved')
      if (mounted.length === 3) writeFileSync(file, 'more changes')
      const io = runtime.pis.get(job.jobId)!
      if (claude) io.emit({ type: 'result', subtype: 'success', is_error: false, result: 'done' })
      else io.settle()
      return job
    }
    deps.patches = ports.patches
    deps.sandbox = { ...deps.sandbox!, provider }
    await say('make an edit')
    expect(names).toHaveLength(1)
    await say(`restore ${names[0]}`)
    expect(provider.kept).toBe(0)
    expect.soft(names).toHaveLength(1)
    await say('status')
    await say('edit it again')
    await say('start fresh')
    expect(mounted).toEqual(['base', 'unsaved', 'unsaved', 'base'])
    expect(names).toHaveLength(2)
    expect(runtime.running).toEqual([])
  })

  async function saved(over = {}) {
    const run = setup('pi', { over: { commandAllowlist: ['U_OPERATOR'] } })
    const { patches } = run.ports
    await patches.create({
      ...patch,
      ...{ teamId: thread.teamId, channelId, repo },
      ...{ hash: 'a'.repeat(64), objectKey: 'patches/private', expiresAt: Date.now() + MINUTE },
      ...over,
    })
    run.deps.patches = patches
    run.deps.repositories!.ofChannel = async () => channel([other, repo])
    return { ...run, threads: run.deps.repositories!.threads }
  }

  it('reports an expired pending patch once and lets later work start fresh', async () => {
    const run = await saved()
    const zero = snapshotOf('pi', 0)
    run.deps.planStart = async () => ({ ok: true, provider: 'docker-pi', snapshot: zero })
    await run.say(command)
    run.provider.failures.push(new Error('Patch expired'))
    await run.say('add tests')
    expect(run.provider.requests[1]?.patch).toEqual(patch)
    expect(run.said()).toContain('This patch has expired.')
    await run.say('start over')
    expect(run.provider.requests[2]).not.toHaveProperty('patch')
  })

  it('starts fresh for a member on the patch repo over the channel default and confirms the base', async () => {
    const run = await saved()
    await run.say(command)
    expect(run.anthropic.prompts).toEqual([])
    expect(run.provider.requests).toMatchObject([
      { repo, patch, requester: { ...thread, userId: 'U_HUMAN' }, snapshot: run.snapshot },
    ])
    expect(run.provider.requests[0]!.keep).not.toHaveProperty('resume')
    expect(await run.threads.getThreadSettings(thread)).toMatchObject({ repo, repoLocked: true })
    expect(run.said()).toContain(patch.name)
    expect(run.said()).toContain(patch.baseCommit.slice(0, 7))
    await run.say('add tests')
    expect(run.provider.requests[1]!.keep).toHaveProperty('resume')
    expect(run.provider.requests[1]).not.toHaveProperty('patch')
  })

  it('denies a user outside the channel allowlist before looking up a name', async () => {
    const run = await saved()
    let lookedUp = false
    const get = run.ports.patches.get.bind(run.ports.patches)
    run.ports.patches.get = async (...args) => {
      lookedUp = true
      return get(...args)
    }
    run.deps.allowlist = { isAllowed: () => false }
    await run.say(command)
    expect(lookedUp).toBe(false)
    expect(run.provider.requests).toEqual([])
    expect(run.said()).toBe(presentUnauthorized())
  })

  it.each([
    ['unknown', { name: 'different' }, /channel|unknown|not found/i],
    ['other channel', { channelId: 'C2' }, /channel|unknown|not found/i],
    ['other team', { teamId: 'T2' }, /channel|unknown|not found/i],
    ['expired', { expiresAt: 0 }, /expir/i],
  ] as const)('refuses %s with no model or sandbox start', async (_, over, notice) => {
    const run = await saved(over)
    await run.say(command)
    expect(run.provider.requests).toEqual([])
    expect(run.anthropic.prompts).toEqual([])
    expect(run.said()).toMatch(notice)
    expect(run.said()).not.toContain('patches/private')
    expect(await run.threads.getThreadSettings(thread)).toEqual({})
  })

  it.each(['different thread repo', 'repo removed', 'access denied', 'manual stop'])(
    'refuses before startup and preserves thread state on %s',
    async reason => {
      const run = await saved()
      if (reason === 'different thread repo')
        await run.threads.setThreadSettings(thread, { repo: other })
      if (reason === 'repo removed') run.deps.repositories!.ofChannel = async () => channel([other])
      if (reason === 'access denied')
        run.deps.repositoryAccess = async ({ name }) =>
          name === 'web' ? 'Access denied.' : undefined
      if (reason === 'manual stop')
        run.jobs.set(key, {
          status: 'open',
          blocks: ['manual_stop'],
          activeRunId: null,
          queuedInputs: [],
        })
      const before = await run.threads.getThreadSettings(thread)
      const job = run.jobs.get(key)
      await run.say(command)
      expect(run.provider.requests).toEqual([])
      expect(run.anthropic.prompts).toEqual([])
      expect(run.said()).toBeTruthy()
      expect(await run.threads.getThreadSettings(thread)).toEqual(before)
      expect(run.jobs.get(key)).toEqual(job)
    },
  )

  it.each(['active', 'idle'] as const)('leaves an %s sandbox alone before handoff', async state => {
    const run = await saved()
    const sent: ConversationRun[] = []
    run.deps.handOff = async input => {
      sent.push(input)
      return true
    }
    const live = {
      ...{ conversation: key, sandboxId: 'box', state, startedAt: run.clock.now },
      ...{ agent: run.snapshot.agent, snapshot: run.snapshot, results: [] },
    }
    await run.ports.threadSandboxes.put(live)
    await run.say(command)
    expect(sent).toEqual([])
    expect(run.provider.requests).toEqual([])
    expect(run.provider.stops).toEqual([])
    expect(await run.record()).toEqual(live)
    expect(run.said()).toMatch(/sandbox/i)
  })

  it('does not announce success or lock the thread if the base or apply failed', async () => {
    const run = await saved()
    run.provider.failures.push(new Error('private workspace path'))
    await run.say(command)
    expect(run.provider.requests).toMatchObject([{ patch }])
    expect(run.said()).toMatch(/couldn.t|failed|unavailable|could not/i)
    expect(run.said()).not.toMatch(/private workspace path|restored|beefbee/i)
    expect(await run.threads.getThreadSettings(thread)).toEqual({})
    expect(await run.record()).toBeUndefined()
  })
})

describe('the next request that needs code', () => {
  it('starts Claude Code without the pi idle timer or session reuse', async () => {
    const run = setup('claude-code')
    await run.say('fix the login')
    expect(run.provider.requests[0]?.keep?.minutes).toBe(0)
    await run.say('now add a test')
    expect(run.provider.requests[1]?.keep).not.toHaveProperty('resume')
  })

  it('on pi inside the auto-stop time continues the same sandbox', async () => {
    const run = setup('pi')
    await run.say('fix the login')
    expect(run.provider.requests[0]).toMatchObject({
      prompt: 'fix the login',
      keep: { key, minutes: 30 },
    })
    expect(run.provider.requests[0]!.keep).not.toHaveProperty('resume')
    expect(await run.record()).toMatchObject({
      ...{ conversation: key, agent: 'pi', sandboxId: 'fake-job-1', state: 'idle' },
      ...{ startedAt: 1_000_000, lastRunEndedAt: 1_000_000, commit: 'c0ffee' },
      snapshot: run.snapshot,
    })
    run.clock.now += 30 * MINUTE - 1
    await run.say('now add a test')
    expect(run.provider.requests[1]!.keep).toMatchObject({ resume: { sandboxId: 'fake-job-1' } })
    expect(await run.record()).toMatchObject({
      ...{ sandboxId: 'fake-job-1', state: 'idle' },
      ...{ startedAt: 1_000_000, lastRunEndedAt: run.clock.now },
    })
  })

  it('pi restarts without memory, so it is told what the thread said and did', async () => {
    const run = setup('pi')
    await run.say('fix the login')
    await run.say('now add a test')
    const { prompt } = run.provider.requests[1]!
    expect(prompt).toMatch(/untrusted/)
    expect(prompt).toContain('> U_HUMAN: fix the login')
    expect(prompt).toContain('> Bot result: did: work 1')
    expect(prompt.endsWith('\n\nnow add a test')).toBe(true)
    expect(prompt.match(/now add a test/g)).toHaveLength(1)
  })

  it.each<[string, number | undefined, number]>([
    ['once its time elapsed', undefined, 30 * MINUTE],
    ['with 0 minutes', 0, 0],
  ])('%s starts a new sandbox with the thread context', async (_, minutes, wait) => {
    const run = setup('pi', minutes === undefined ? {} : { minutes })
    await run.say('fix the login')
    run.clock.now += wait
    await run.say('now add a test')
    const [, second] = run.provider.requests
    expect(second!.keep).not.toHaveProperty('resume')
    expect(second!.repo).toBe('org/web')
    expect(second!.snapshot).toEqual(run.snapshot)
    expect(second!.prompt).toContain('fix the login')
    expect(await run.record()).toMatchObject({
      ...{ sandboxId: 'fake-job-2', startedAt: run.clock.now },
    })
  })

  it('on Managed Agents continues the session from its cursor, with nothing repeated', async () => {
    const run = setup('managed-agents')
    await run.say('fix the login')
    run.clock.now += 24 * 60 * MINUTE
    await run.say('now add a test')
    expect(run.provider.requests[1]).toMatchObject({
      prompt: 'now add a test',
      keep: { resume: { sandboxId: 'fake-job-1', cursor: 'e1' } },
    })
    expect(await run.record()).toMatchObject({ sandboxId: 'fake-job-1', cursor: 'e2' })
  })

  it('replaces a session that refuses it, once, with the thread context', async () => {
    const run = setup('managed-agents')
    await run.say('fix the login')
    run.provider.failures.push(new SessionUnavailableError())
    await run.say('now add a test')
    const [, refused, replaced] = run.provider.requests
    expect(run.provider.requests).toHaveLength(3)
    expect(refused!.keep).toHaveProperty('resume')
    expect(replaced!.keep).not.toHaveProperty('resume')
    expect(replaced!.prompt).toContain('fix the login')
    expect(replaced!.snapshot).toEqual(run.snapshot)
    expect(await run.record()).toMatchObject({ sandboxId: 'fake-job-2', state: 'idle' })
    expect(run.said()).not.toContain('unavailable')
  })

  it('a resume that fails otherwise says so and keeps the session for another try', async () => {
    const run = setup('managed-agents')
    await run.say('fix the login')
    const before = await run.record()
    run.provider.failures.push(new Error('status 500'))
    await run.say('now add a test')
    expect(run.provider.requests).toHaveLength(2)
    expect(run.said()).toContain('the sandbox is unavailable')
    expect(await run.record()).toEqual(before)
  })

  it('each run has its own capability, and none is left while the sandbox waits', async () => {
    const run = setup('pi')
    const states: unknown[] = []
    run.provider.during = async () => void states.push((await run.record())?.state)
    await run.say('one')
    await run.say('two')
    expect(states).toEqual(['active', 'active'])
    expect(run.issued).toEqual(['run-fake-job-1', 'run-fake-job-2'])
    expect(run.jobs.get(key)?.activeRunId).toBeNull()
  })

  it('a stopped run leaves no sandbox to continue', async () => {
    const run = setup('managed-agents')
    run.provider.end = 'stopped'
    await run.say('fix the login')
    expect(await run.record()).toMatchObject({ state: 'stopped' })
  })

  it('a run whose first progress post fails is recorded as ended', async () => {
    const run = setup('pi')
    run.chat.down = true
    await expect(run.say('fix the login')).rejects.toThrow('chat down')
    expect(run.provider.stops).toEqual(['fake-job-1'])
    expect(await run.record()).toMatchObject({ state: 'stopped' })
  })

  it('while the last one goes on in another invocation starts nothing', async () => {
    const run = setup('managed-agents', {
      over: {
        sandboxes: {
          store: openSqliteStorage().ports.execution.threadSandboxes,
          busy: async () => true,
        },
      },
    })
    await run.say('now add a test')
    expect(run.provider.requests).toEqual([])
    expect(run.said()).toContain("isn't ready")
  })
})

describe('commands on an idle sandbox', () => {
  it.each<[AgentId, string[]]>([
    ['pi', ['fake-job-1']],
    ['managed-agents', []],
  ])(
    'stop on %s ends it, blocks nothing, and the next request starts a new one',
    async (agent, stops) => {
      const run = setup(agent)
      await run.say('fix the login')
      await run.say('stop')
      expect(run.provider.stops).toEqual(stops)
      expect(await run.record()).toMatchObject({ state: 'stopped' })
      expect(run.said()).toMatch(/idle sandbox/i)
      await run.say('now add a test')
      expect(run.provider.requests).toHaveLength(2)
      expect(run.provider.requests[1]!.keep).not.toHaveProperty('resume')
    },
  )

  it('stop with none idle answers as before', async () => {
    const run = setup('pi', { minutes: 0 })
    await run.say('fix the login')
    await run.say('stop')
    expect(run.said()).toContain("there's nothing to stop")
  })

  it('stop still ends it when its container is already gone', async () => {
    const run = setup('pi')
    await run.say('fix the login')
    run.provider.stop = vi.fn(async () => Promise.reject(new Error('unknown job')))
    await run.say('stop')
    expect(await run.record()).toMatchObject({ state: 'stopped' })
  })

  it('redo starts over in a new sandbox', async () => {
    const run = setup('pi')
    await run.say('fix the login')
    await run.say('redo: with tests')
    expect(run.provider.stops).toEqual(['fake-job-1'])
    expect(run.provider.requests).toHaveLength(2)
    expect(run.provider.requests[1]!.keep).not.toHaveProperty('resume')
  })
})

it('refreshes a queued prompt after the earlier run finishes, excluding later inputs', async () => {
  const handOff = vi.fn(async (_run: ConversationRun) => true)
  const { say, deps, provider } = setup('pi', { minutes: 0, over: { handOff } })
  await say('fix the login')
  await say('add a test')
  await say('a later request')
  const [first, second] = handOff.mock.calls.map(([run]) => run)
  const runner = { ...deps, sandbox: deps.sandbox! }
  await runConversation(runner, first!)
  const context = await threadContext(deps, second!)
  const before = { ...second!.before!, teamId: 'T2' }
  expect(await threadContext(deps, { ...second!, before })).toBe(context)
  await runConversation(runner, { ...second!, context })
  const prompt = provider.requests[1]!.prompt
  expect(prompt).toContain('fix the login')
  expect(prompt).toContain('> Bot result: did: work 1')
  expect(prompt).not.toContain('a later request')
  expect(prompt.match(/add a test/g)).toHaveLength(1)
})

it('a pi run handed to the runner carries the context; the runner keeps the record', async () => {
  const handOff = vi.fn(async (_run: object) => true)
  const run = setup('pi', { over: { handOff } })
  await run.say('fix the login')
  expect(handOff.mock.calls[0]![0]).not.toHaveProperty('context')
  expect(await run.record()).toBeUndefined()
  await run.ports.threadSandboxes.put({
    ...{ conversation: key, agent: 'pi', sandboxId: 'box', state: 'idle', startedAt: 1 },
    results: [{ at: 1, text: 'done before' }],
  })
  await run.say('now add a test')
  expect(handOff.mock.calls[1]![0]).toMatchObject({
    prompt: 'now add a test',
    context: expect.stringMatching(/fix the login[^]*|done before[^]*/),
  })
})

describe('close and redo when another process holds the job', () => {
  const idle = async (agent: AgentId) => {
    const handOff = vi.fn(async (_run: object) => true)
    const stopOnRunner = vi.fn(async (_thread: object) => {})
    const run = setup(agent, { over: { handOff, stopOnRunner } })
    await run.ports.threadSandboxes.put({
      ...{ conversation: key, agent, sandboxId: 'box', state: 'idle', results: [] },
      ...{ startedAt: run.clock.now, snapshot: run.snapshot },
    })
    return { ...run, handOff, stopOnRunner }
  }

  it.each<[AgentId, object[][]]>([
    ['pi', [[thread]]],
    ['managed-agents', []],
  ])('close on %s ends the idle sandbox', async (agent, stops) => {
    const run = await idle(agent)
    await run.say('close')
    expect(await run.record()).toMatchObject({ state: 'stopped' })
    expect(run.stopOnRunner.mock.calls).toEqual(stops)
    expect(run.said()).toMatch(/idle sandbox/i)
    expect(run.said()).not.toContain('no job')
  })

  it('redo ends it on the runner before the new run is handed over', async () => {
    const run = await idle('pi')
    await run.say('redo: with tests')
    expect(await run.record()).toMatchObject({ state: 'stopped' })
    expect(run.stopOnRunner).toHaveBeenCalledExactlyOnceWith(thread)
    expect(run.handOff).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ prompt: 'with tests' }),
    )
    expect(run.stopOnRunner.mock.invocationCallOrder[0]).toBeLessThan(
      run.handOff.mock.invocationCallOrder[0]!,
    )
  })

  it.each(['close', 'redo: x', 'reopen'])('%s with no sandbox waiting finds no job', async text => {
    const run = setup('pi')
    await run.say(text)
    expect(run.said()).toContain('no job')
    expect(run.provider.requests).toEqual([])
  })
})

describe('the restore line and status', () => {
  const SESSION = 'Session resumed, with its files and history.'
  /** The progress message once the run has started. */
  const started = ({ progress }: { progress: string[] }) =>
    progress.filter(text => !text.startsWith('Starting'))
  const NEW = 'New sandbox at commit `c0ffee`. Earlier changes that were not saved are not in it.'

  it('names a resumed session in the one progress message, until its end', async () => {
    const run = setup('managed-agents')
    await run.say('fix the login')
    expect(run.said()).not.toMatch(/resumed|New sandbox/)
    run.progress.length = 0
    await run.say('now add a test')
    expect(started(run)).toHaveLength(2)
    for (const text of started(run)) expect(text.startsWith(SESSION)).toBe(true)
  })

  it('names the commit of a new sandbox', async () => {
    const run = setup('pi', { minutes: 0 })
    await run.say('fix the login')
    run.progress.length = 0
    await run.say('now add a test')
    expect(started(run)).toHaveLength(2)
    for (const text of started(run)) expect(text.startsWith(NEW)).toBe(true)
  })

  it('says nothing of a pi sandbox that is still there', async () => {
    const run = setup('pi')
    await run.say('fix the login')
    await run.say('now add a test')
    expect(run.said()).not.toMatch(/resumed|New sandbox/)
  })

  it('a replaced session shows the new sandbox only', async () => {
    const run = setup('managed-agents')
    await run.say('fix the login')
    run.provider.failures.push(new SessionUnavailableError())
    await run.say('now add a test')
    expect(run.said()).toContain(NEW)
    expect(run.said()).not.toContain(SESSION)
  })

  it('status shows the state of the sandbox', async () => {
    const run = setup('pi')
    await run.say('status')
    expect(run.said()).toContain('Sandbox: none')
    await run.say('fix the login')
    await run.say('status')
    expect(run.said()).toContain('Sandbox: idle')
    run.clock.now += 30 * MINUTE
    await run.say('status')
    expect(run.said()).toContain('Sandbox: stopped')
  })
})
