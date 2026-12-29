import { mkdtempSync, rmSync } from 'node:fs'
import { jobKey } from '../job-key.js'
import { queueKey } from '../next-run-input.js'
import { tmpdir } from 'node:os'
import { testAdmission } from '../test-utils/test-admission.js'
import { join } from 'node:path'
import { describe, it, expect, onTestFinished } from 'vitest'
import {
  makeTestConfig,
  FakeConversationPublisher,
  makeChannelMessage,
  withChannels,
} from '@learnn/shared/test-utils'
import { createLogger } from '@learnn/shared'
import { openTestDb, openDb, SqliteInputStore, SqlitePendingInputs } from '@learnn/storage-sqlite'
import {
  presentError,
  presentInputQueued,
  presentJobClosed,
  presentResumeConfirmed,
  presentRepositorySetup,
  presentStopConfirmed,
  type ProgressSink,
} from '@learnn/collaboration'
import { FakeGitHubBacklogApi } from '@learnn/connectors/test-utils'
import {
  InMemoryFakeSandboxProvider,
  InMemoryRunCapabilityStore,
} from '@learnn/execution/test-utils'
import { InputDeliveryUnknownError, type RunCapability } from '@learnn/execution'
import { handleMention, type MentionPipelineDeps } from '../pipeline.js'
import { openSandboxConversation, type SandboxConversationDeps } from '../sandbox-conversation.js'
import type { JobState } from '../stop-resume.js'
import { FakeSkillExecutor, scriptCoordinator } from '../test-utils/index.js'
import { SandboxSkillExecutor } from '../skills/dispatch.js'

/**
 * Finding r0-1 (Major), round 1: the stop kill-switch must work for a job STARTED
 * through the real producer (`openSandboxConversation`), with NO hand-seeded
 * `jobs.set` / `execution.issue`. Contract seams (the implementer wires to them):
 *  - `SandboxConversationDeps` carries `jobs` (get/set by threadTs) and
 *    `execution` (an issuer: `issue(capability, grants?)`); starting a conversation
 *    registers an open JobState (activeRunId non-null) at `target.threadTs` and
 *    issues that run's capability.
 *  - `MentionPipelineDeps` carries `provider` (`stop(jobId)`); a stop calls it.
 */

interface RunIssuer {
  issue(capability: RunCapability, grants?: readonly string[]): void
}
interface JobStore {
  get(threadTs: string): JobState | null
  set(threadTs: string, job: JobState): void
}
interface ProducerDeps extends SandboxConversationDeps {
  jobs: JobStore
  execution: RunIssuer
}
interface StopDeps extends MentionPipelineDeps {
  provider: { stop(jobId: string): Promise<void> }
}

class MapJobStore implements JobStore {
  private readonly map = new Map<string, JobState>()
  get(threadTs: string): JobState | null {
    return this.map.get(threadTs) ?? null
  }
  set(threadTs: string, job: JobState): void {
    this.map.set(threadTs, job)
  }
}

class SpyProvider extends InMemoryFakeSandboxProvider {
  readonly stopped: string[] = []
  override async stop(jobId: string): Promise<void> {
    this.stopped.push(jobId)
    await super.stop(jobId)
  }
}

class NullSink implements ProgressSink {
  async open(): Promise<string> {
    return 'ts'
  }
  async update(): Promise<void> {}
}
/** A capability store whose revoke always fails (fail-closed probe). */
class FailingRevokeStore extends InMemoryRunCapabilityStore {
  override async revokeCapability(): Promise<void> {
    throw new Error('revoke down')
  }
}

const logger = createLogger('silent')
/** Let concurrent work run until it blocks on a pending promise (stores answer in microtasks). */
const settle = async () => {
  for (let i = 0; i < 100; i++) await Promise.resolve()
}
const ALLOWLIST = ['U_ALICE'] as const
const request = { channelId: 'C_FOO_TAG', repo: 'foomakers/foo-tag', prompt: 'do it' }
const targetFor = (threadTs: string) => ({ teamId: 'T1', channelId: 'C_FOO_TAG', threadTs })
const keyFor = (threadTs: string) => jobKey(targetFor(threadTs))

function setup(execution: InMemoryRunCapabilityStore = new InMemoryRunCapabilityStore()): {
  provider: SpyProvider
  jobs: MapJobStore
  execution: InMemoryRunCapabilityStore
  publisher: FakeConversationPublisher
  producer: ProducerDeps
  pipeline: StopDeps
} {
  const provider = new SpyProvider()
  const jobs = new MapJobStore()
  const publisher = new FakeConversationPublisher()
  const producer: ProducerDeps = { provider, progress: new NullSink(), logger, jobs, execution }
  const pipeline: StopDeps = {
    ...withChannels(makeTestConfig()),
    allowlist: { isAllowed: () => true },
    inputs: new SqliteInputStore(openTestDb()),
    anthropic: scriptCoordinator({ verdict: { verdict: 'answerable', confidence: 'high' } }),
    publisher,
    backlog: new FakeGitHubBacklogApi({ issues: [] }),
    logger,
    execution,
    jobs,
    commandAllowlist: ALLOWLIST,
    provider,
  }
  return { provider, jobs, execution, publisher, producer, pipeline }
}
let seq = 0
const say = (pipeline: StopDeps, threadTs: string, text: string) =>
  handleMention(
    pipeline,
    makeChannelMessage({
      userId: 'U_ALICE',
      threadTs,
      // Slack ts is unique per message: deliveries are keyed by it.
      ts: `${threadTs.split('.')[0]}.${String(1000 + ++seq).padStart(6, '0')}`,
      eventId: `Ev-${seq}`,
      text,
    }),
  )

async function start(producer: ProducerDeps, threadTs: string): Promise<string> {
  const outcome = await openSandboxConversation(producer, request, targetFor(threadTs))
  if (!outcome.ok) throw new Error('expected an open conversation')
  return outcome.conversation.jobId
}

describe('stop on a job started through the real producer (finding r0-1)', () => {
  it.each(['stop', 'resume', 'close', 'reopen', 'redo: retry'])(
    'requires a repository for %s in a chat-only conversation',
    async text => {
      const { pipeline, publisher } = setup()
      pipeline.config = {
        ...pipeline.config,
        channels: [{ channelId: 'C_FOO_TAG', allowlist: [], admins: [] }],
      }

      await say(pipeline, '42', text)

      expect(publisher.replies.at(-1)?.text).toBe(presentRepositorySetup())
    },
  )

  it.each([
    ['chat-only group', { teamId: 'T1', channelId: '-1002' }, undefined, presentRepositorySetup()],
    ['bound group', { teamId: 'T1', channelId: '-1002' }, 'org/second', presentJobClosed()],
    [
      'other workspace',
      { teamId: 'T2', channelId: 'C_FOO_TAG' },
      'foomakers/foo-tag',
      presentJobClosed(),
    ],
  ])('keeps an active run isolated from the %s', async (_label, scope, repo, reply) => {
    const { teamId, channelId } = scope
    const { provider, jobs, execution, publisher, producer, pipeline } = setup()
    const threadTs = '42'
    const jobId = await start(producer, threadTs)
    const runId = jobs.get(keyFor(threadTs))?.activeRunId ?? ''
    if (channelId !== 'C_FOO_TAG') {
      const added = { channelId, ...(repo ? { repo } : {}), allowlist: [], admins: [] }
      const channels = [...pipeline.config.channels, added]
      Object.assign(pipeline, withChannels({ ...pipeline.config, channels }))
    }

    await handleMention(
      pipeline,
      makeChannelMessage({
        teamId,
        channelId,
        threadTs,
        ts: '43',
        userId: 'U_ALICE',
        text: 'stop',
      }),
    )

    expect.soft(await execution.isCapabilityValid(runId)).toBe(true)
    expect.soft(provider.stopped).toEqual([])
    expect.soft(publisher.replies.at(-1)).toEqual({ channelId, threadTs, text: reply })
    await say(pipeline, threadTs, 'stop')
    expect(publisher.replies.at(-1)?.text).toBe(presentStopConfirmed())
    expect(provider.stopped).toEqual([jobId])
  })

  it('r0-1-w1: starting a conversation registers an open JobState and issues the run capability', async () => {
    const { jobs, execution, producer } = setup()
    await start(producer, '300.1')

    const job = jobs.get(keyFor('300.1'))
    expect(job?.status).toBe('open')
    expect(job?.activeRunId).not.toBeNull()
    expect(await execution.isCapabilityValid(job?.activeRunId ?? '')).toBe(true)
  })

  it('r0-1-w2: `stop` after a real start stops via the provider, revokes, blocks, confirms', async () => {
    const { provider, jobs, execution, publisher, producer, pipeline } = setup()
    const jobId = await start(producer, '301.1')
    const runId = jobs.get(keyFor('301.1'))?.activeRunId ?? ''

    await say(pipeline, '301.1', 'stop')

    expect(provider.stopped).toEqual([jobId])
    expect((await provider.result(jobId)).status).toBe('stopped')
    expect(await execution.isCapabilityValid(runId)).toBe(false)
    expect(jobs.get(keyFor('301.1'))?.blocks).toContain('manual_stop')
    expect(publisher.replies.at(-1)?.text).toBe(presentStopConfirmed())
  })

  it('r0-1-w3: `resume` after a real start + stop lifts manual_stop and confirms', async () => {
    const { jobs, publisher, producer, pipeline } = setup()
    await start(producer, '302.1')
    expect(jobs.get(keyFor('302.1'))?.status).toBe('open')
    await say(pipeline, '302.1', 'stop')
    await say(pipeline, '302.1', 'resume')

    expect(jobs.get(keyFor('302.1'))?.blocks).not.toContain('manual_stop')
    expect(publisher.replies.at(-1)?.text).toBe(presentResumeConfirmed())
  })

  it('stop after resume blocks the idle job without stopping the old provider job again', async () => {
    const { provider, jobs, publisher, producer, pipeline } = setup()
    const jobId = await start(producer, '308.1')
    await say(pipeline, '308.1', 'stop')
    await say(pipeline, '308.1', 'resume')
    expect(jobs.get(keyFor('308.1'))).toMatchObject({ jobId, activeRunId: null, blocks: [] })

    await say(pipeline, '308.1', 'stop')

    expect(provider.stopped).toEqual([jobId])
    expect(jobs.get(keyFor('308.1'))?.blocks).toContain('manual_stop')
    expect(publisher.replies.at(-1)?.text).toBe(presentStopConfirmed())
  })

  it('r0-1-w4: a failed revoke is fail-closed — provider NOT stopped, no block, error reply', async () => {
    const { provider, jobs, publisher, producer, pipeline } = setup(new FailingRevokeStore())
    await start(producer, '303.1')
    expect(jobs.get(keyFor('303.1'))?.status).toBe('open')

    await say(pipeline, '303.1', 'stop')

    expect(provider.stopped).toEqual([])
    expect(jobs.get(keyFor('303.1'))?.blocks).not.toContain('manual_stop')
    expect(publisher.replies.at(-1)?.text).toBe(presentError(pipeline.config.channel.botName))
  })

  it('reports an error without stopping or blocking when capability verification rejects', async () => {
    const { provider, jobs, execution, publisher, producer, pipeline } = setup()
    await start(producer, '309.1')
    execution.isCapabilityValid = async () => {
      throw new Error('capability verification failed')
    }

    await say(pipeline, '309.1', 'stop')

    expect(provider.stopped).toEqual([])
    expect(jobs.get(keyFor('309.1'))?.blocks).not.toContain('manual_stop')
    expect(publisher.replies.at(-1)?.text).toBe(presentError(pipeline.config.channel.botName))
  })

  it('r0-1-w5: stopping one thread leaves another started thread running', async () => {
    const { provider, jobs, execution, producer, pipeline } = setup()
    await start(producer, '304.1')
    const otherJob = await start(producer, '304.2')
    const otherRun = jobs.get(keyFor('304.2'))?.activeRunId ?? ''
    expect(otherRun).not.toBe('')

    await say(pipeline, '304.1', 'stop')

    expect(provider.stopped).not.toContain(otherJob)
    expect(await execution.isCapabilityValid(otherRun)).toBe(true)
    expect(jobs.get(keyFor('304.2'))?.blocks).toEqual([])
  })

  it('r0-1-finished: a job whose session already finished leaves `open`; a later stop is job-closed', async () => {
    const { provider, jobs, publisher, producer, pipeline } = setup()
    const outcome = await openSandboxConversation(producer, request, targetFor('307.1'))
    if (!outcome.ok) throw new Error('expected an open conversation')
    await provider.complete(outcome.conversation.jobId)
    await outcome.conversation.done

    expect(['done', 'closed']).toContain(jobs.get(keyFor('307.1'))?.status)
    await say(pipeline, '307.1', 'stop')
    expect(provider.stopped).toEqual([])
    expect(publisher.replies.at(-1)?.text).toBe(presentJobClosed())
  })

  it('r0-1-c1: control — `stop` in a thread with no started job replies job-closed, stops nothing', async () => {
    const { provider, publisher, pipeline } = setup()
    await say(pipeline, '305.1', 'stop')

    expect(provider.stopped).toEqual([])
    expect(publisher.replies.at(-1)?.text).toBe(presentJobClosed())
  })

  it('r0-1-c2: control — a failed open registers no job and issues no capability', async () => {
    const { provider, jobs, producer } = setup()
    provider.startJob = async () => {
      throw new Error('boom')
    }
    const outcome = await openSandboxConversation(producer, request, targetFor('306.1'))

    expect(outcome.ok).toBe(false)
    expect(jobs.get(keyFor('306.1'))).toBeNull()
  })
})

const refine = {
  name: 'refine',
  path: '.agents/skills/refine/SKILL.md',
  frontmatter: { name: 'refine', description: 'refine', connectors: [], levels: [] },
}

it('r9-19 cancels a skill stopped during cold discovery before any session opens', async () => {
  const { pipeline, jobs, provider, publisher } = setup()
  const lookup = Promise.withResolvers<void>()
  const thread = '317.1'
  pipeline.commands = {
    skills: async () => {
      await lookup.promise
      return { runnable: [refine], errors: [] }
    },
    admission: await testAdmission(publisher, new SandboxSkillExecutor(provider)),
  }
  const run = say(pipeline, thread, 'run refine: story 28')
  await settle()
  await say(pipeline, thread, 'stop')
  lookup.resolve()
  await new Promise(resolve => setImmediate(resolve))
  const id = jobs.get(keyFor(thread))?.jobId
  if (id) await provider.complete(id)
  await run
  expect(provider.startedChannels).toEqual([])
  expect(jobs.get(keyFor(thread))).toMatchObject({ blocks: ['manual_stop'], activeRunId: null })
  expect(publisher.replies.at(-1)?.text).toBe(presentStopConfirmed())
  await say(pipeline, thread, 'resume')
  expect(jobs.get(keyFor(thread))?.blocks).toEqual([])
})

it.each(['discovery', 'open'])(
  'r9-22 sends the initial input once when a no-op resume overlaps %s',
  async phase => {
    const { pipeline, jobs, provider, publisher } = setup()
    const thread = '319.1'
    const entered = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    const reply = Promise.withResolvers<void>()
    const hold = () => {
      entered.resolve()
      return release.promise
    }
    const startJob = provider.startJob.bind(provider)
    provider.startJob = async req => {
      if (phase === 'open') await hold()
      return startJob(req)
    }
    pipeline.commands = {
      skills: async () => {
        if (phase === 'discovery') await hold()
        return { runnable: [refine], errors: [] }
      },
      admission: await testAdmission(publisher, new SandboxSkillExecutor(provider)),
    }
    publisher.publishInThread = () => reply.promise
    const run = say(pipeline, thread, 'run refine: story 28')
    await entered.promise
    const resume = say(pipeline, thread, 'resume')
    release.resolve()
    await new Promise(resolve => setImmediate(resolve))
    reply.resolve()
    await resume
    await new Promise(resolve => setImmediate(resolve))
    const jobId = jobs.get(keyFor(thread))?.jobId
    expect(jobId).toBeDefined()
    await provider.complete(jobId!)
    await run
    expect((await provider.result(jobId!)).output).toBe('echo: story 28')
  },
)

it('r11-30 keeps a cancelled skill silent when its stream ends without a terminal event', async () => {
  const { pipeline, provider, publisher } = setup()
  const thread = '330.2'
  pipeline.commands = {
    skills: { runnable: [refine], errors: [] },
    admission: await testAdmission(publisher, new SandboxSkillExecutor(provider)),
  }
  // Stop is accepted but the job never emits a terminal event: the stream just ends.
  const stopped = Promise.withResolvers<void>()
  const delivered = Promise.withResolvers<void>()
  provider.stop = async () => {
    stopped.resolve()
  }
  provider.result = async id => ({ jobId: id, status: 'failed', output: '', disconnected: true })
  provider.events = () => ({
    [Symbol.asyncIterator]: () => ({
      next: async () => {
        await Promise.all([stopped.promise, delivered.promise])
        return { value: undefined, done: true }
      },
    }),
  })
  const entered = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  const send = provider.sendInput.bind(provider)
  provider.sendInput = async (id, text) => {
    entered.resolve()
    await release.promise
    await send(id, text)
    delivered.resolve()
  }
  const interrupted = say(pipeline, thread, 'run refine: cancelled')
  await entered.promise
  await say(pipeline, thread, 'stop')
  await say(pipeline, thread, 'resume')
  release.resolve()
  await interrupted
  expect(publisher.replies.map(reply => reply.text)).toEqual([
    presentStopConfirmed(),
    presentResumeConfirmed(),
  ])
})

it.each([false, true])(
  'r11-30 keeps a delayed skill cancelled after resume with replacement %s',
  async replace => {
    const { pipeline, provider, publisher } = setup()
    const thread = '330.1'
    pipeline.commands = {
      skills: { runnable: [refine], errors: [] },
      admission: await testAdmission(publisher, new SandboxSkillExecutor(provider)),
    }
    const entered = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    const sent = Promise.withResolvers<string>()
    const send = provider.sendInput.bind(provider)
    provider.sendInput = async (id, text) => {
      if (text === 'cancelled') {
        entered.resolve()
        await release.promise
      }
      await send(id, text)
      sent.resolve(id)
    }
    const interrupted = say(pipeline, thread, 'run refine: cancelled')
    await entered.promise
    await say(pipeline, thread, 'stop')
    await say(pipeline, thread, 'resume')
    const next = replace && say(pipeline, thread, 'run refine: replacement')
    if (replace) await sent.promise
    release.resolve()
    await interrupted
    if (replace) await provider.complete(await sent.promise)
    await next
    expect(publisher.replies.map(reply => reply.text)).toEqual([
      presentStopConfirmed(),
      presentResumeConfirmed(),
      ...(replace ? ['echo: replacement'] : []),
    ])
  },
)

it('r8-10 checks every job block before dispatch and preserves queued inputs', async () => {
  const { producer, pipeline, jobs, publisher } = setup()
  const executor = new FakeSkillExecutor()
  pipeline.commands = {
    skills: { runnable: [refine], errors: [] },
    admission: await testAdmission(publisher, executor),
  }
  const thread = '310.1'
  await start(producer, thread)
  await say(pipeline, thread, 'stop')
  const stopped = jobs.get(keyFor(thread))!
  const run = () => say(pipeline, thread, 'run refine: story 28')
  await run()
  expect(executor.invocations).toHaveLength(0)
  expect(publisher.replies.at(-1)?.text).toMatch(/blocked/i)

  for (const block of ['budget', 'policy', 'question', 'uncertain_operation'] as const) {
    jobs.set(keyFor(thread), { ...stopped, blocks: ['manual_stop', block], queuedInputs: ['keep'] })
    await say(pipeline, thread, 'resume')
    await run()
    expect(executor.invocations).toHaveLength(0)
    expect(jobs.get(keyFor(thread))).toMatchObject({ blocks: [block], queuedInputs: ['keep'] })
  }

  jobs.set(keyFor(thread), stopped)
  await say(pipeline, thread, 'resume')
  await run()
  expect(executor.invocations).toHaveLength(1)
})

async function delayedStop() {
  const ctx = setup()
  const { provider, producer, pipeline } = ctx
  const thread = '311.1'
  const jobId = await start(producer, thread)
  const entered = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  const close = provider.stop.bind(provider)
  provider.stop = async id => {
    entered.resolve()
    await release.promise
    await close(id)
  }
  const stop = () => say(pipeline, thread, 'stop')
  const stopping = stop()
  await entered.promise
  return { ...ctx, thread, jobId, stop, stopping, release: release.resolve }
}

describe('r8-11 serializes thread transitions', () => {
  it.each(['active', 'opening'])(
    'r11-29 keeps a slow stop confirmation before resume for an %s session',
    async phase => {
      const { producer, pipeline, provider, publisher, jobs, execution } = setup()
      const thread = '329.1'
      const entered = Promise.withResolvers<void>()
      const release = Promise.withResolvers<void>()
      const publish = publisher.publishInThread.bind(publisher)
      publisher.publishInThread = async reply => {
        if (reply.text === presentStopConfirmed()) {
          entered.resolve()
          await release.promise
        }
        await publish(reply)
      }
      const opening = start(producer, thread)
      if (phase === 'active') await opening
      const stopping = say(pipeline, thread, 'stop')
      await entered.promise
      const resuming = say(pipeline, thread, 'resume')
      const other = say(pipeline, '329.2', 'stop')
      await new Promise(resolve => setImmediate(resolve))
      const replacement = await start(producer, thread)
      const independent = publisher.replies.some(reply => reply.threadTs === '329.2')
      release.resolve()
      await Promise.all([opening, stopping, resuming, other])

      expect(independent).toBe(true)
      expect(await execution.isCapabilityValid(jobs.get(keyFor(thread))!.activeRunId!)).toBe(true)
      await provider.complete(replacement)
      const replies = publisher.replies.filter(reply => reply.threadTs === thread)
      expect(replies.slice(-2).map(reply => reply.text)).toEqual([
        presentStopConfirmed(),
        presentResumeConfirmed(),
      ])
    },
  )

  it('r10-24 revokes an active run while a no-op resume reply is still pending', async () => {
    const { producer, pipeline, provider, publisher, jobs, execution } = setup()
    const thread = '322.1'
    const opened = await openSandboxConversation(producer, request, targetFor(thread))
    if (!opened.ok) throw new Error('open failed')
    const { conversation } = opened
    const runId = jobs.get(keyFor(thread))!.activeRunId!
    const reply = Promise.withResolvers<void>()
    const entered = Promise.withResolvers<void>()
    const publish = publisher.publishInThread.bind(publisher)
    publisher.publishInThread = () => {
      publisher.publishInThread = publish
      entered.resolve()
      return reply.promise
    }
    const resume = say(pipeline, thread, 'resume')
    await entered.promise
    const stop = say(pipeline, thread, 'stop')
    await new Promise(resolve => setImmediate(resolve))
    const valid = await execution.isCapabilityValid(runId)
    await provider.complete(conversation.jobId)
    await new Promise(resolve => setImmediate(resolve))
    reply.resolve()
    await Promise.all([resume, stop, conversation.done])

    expect(valid).toBe(false)
    expect(provider.stopped).toEqual([conversation.jobId])
    expect(jobs.get(keyFor(thread))).toMatchObject({ status: 'open', blocks: ['manual_stop'] })
    expect(publisher.replies.at(-1)?.text).toBe(presentStopConfirmed())
  })

  it('r10-24 orders natural completion behind an accepted stop still revoking', async () => {
    const { producer, pipeline, provider, jobs, execution } = setup()
    const thread = '323.1'
    const opened = await openSandboxConversation(producer, request, targetFor(thread))
    if (!opened.ok) throw new Error('open failed')
    const { conversation } = opened
    const entered = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    const revoke = execution.revokeCapability.bind(execution)
    execution.revokeCapability = async id => {
      execution.revokeCapability = revoke
      entered.resolve()
      await release.promise
      await revoke(id)
    }
    const stop = say(pipeline, thread, 'stop')
    await entered.promise
    await provider.complete(conversation.jobId)
    await new Promise(resolve => setImmediate(resolve))
    release.resolve()
    await Promise.all([stop, conversation.done])

    expect(jobs.get(keyFor(thread))).toMatchObject({ status: 'open', blocks: ['manual_stop'] })
  })

  it('closes once for overlapping stops, then applies resume in order', async () => {
    const { pipeline, jobs, provider, thread, jobId, stop, stopping, release } = await delayedStop()
    const again = stop()
    const resume = say(pipeline, thread, 'resume')
    await new Promise(resolve => setImmediate(resolve))
    release()
    await Promise.all([stopping, again, resume])
    expect(provider.stopped).toEqual([jobId])
    expect(jobs.get(keyFor(thread))).toMatchObject({ activeRunId: null, blocks: [] })
  })

  it('never overwrites a replacement job after a delayed close', async () => {
    const { jobs, thread, stopping, release, publisher } = await delayedStop()
    const newer = { ...jobs.get(keyFor(thread))!, jobId: 'new', activeRunId: 'run-new', blocks: [] }
    jobs.set(keyFor(thread), newer)
    release()
    await stopping
    expect(jobs.get(keyFor(thread))).toEqual(newer)
    expect(publisher.replies.at(-1)?.text).not.toBe(presentStopConfirmed())
  })

  it('keeps new inputs and blocks for the same run and leaves other threads independent', async () => {
    const { jobs, producer, thread, stopping, release } = await delayedStop()
    const other = await start(producer, '312.1')
    jobs.set(keyFor(thread), {
      ...jobs.get(keyFor(thread))!,
      blocks: ['budget'],
      queuedInputs: ['new'],
    })
    release()
    await stopping
    expect(jobs.get(keyFor(thread))).toMatchObject({
      activeRunId: null,
      blocks: ['budget', 'manual_stop'],
      queuedInputs: ['new'],
    })
    expect(jobs.get(keyFor('312.1'))?.jobId).toBe(other)
  })

  it('prevents a second provider session while close is pending', async () => {
    const { producer, provider, thread, stopping, release } = await delayedStop()
    const attempt = await openSandboxConversation(producer, request, targetFor(thread))
    release()
    await stopping
    expect(attempt.ok).toBe(false)
    expect(provider.startedChannels).toHaveLength(1)
  })
})

function sharedQueue() {
  const dir = mkdtempSync(join(tmpdir(), 'stop-resume-'))
  const path = join(dir, 'queue.db')
  const db = openDb(path)
  const writer = openDb(path)
  db.pragma('busy_timeout = 0')
  onTestFinished(() => {
    writer.close()
    db.close()
    rmSync(dir, { recursive: true })
  })
  const reopen = () => {
    const other = openDb(path)
    onTestFinished(() => other.close())
    return new SqlitePendingInputs(other)
  }
  return { pending: new SqlitePendingInputs(db), writer, reopen }
}

it.each(['stop', 'failed close', 'queue failure'])(
  'r11-28 tracks the reopened session under a SQLite writer lock on %s',
  async scenario => {
    const { producer, pipeline, provider, jobs, execution, publisher } = setup()
    const { pending, writer } = sharedQueue()
    const deps = { ...producer, pending }
    const thread = '327.1'
    const first = await start(deps, thread)
    await pending.append(first, 'keep')
    await say(pipeline, thread, 'stop')
    await say(pipeline, thread, 'resume')
    const opened = Promise.withResolvers<string>()
    const release = Promise.withResolvers<void>()
    const open = provider.startJob.bind(provider)
    provider.startJob = async req => {
      const job = await open(req)
      opened.resolve(job.jobId)
      await release.promise
      return job
    }
    const reopening = openSandboxConversation(deps, request, targetFor(thread))
    const second = await opened.promise
    const close = provider.stop.bind(provider)
    if (scenario === 'failed close') {
      provider.stop = async () => {
        throw new Error('offline')
      }
    }
    if (scenario !== 'queue failure') await say(pipeline, thread, 'stop')
    writer.exec('BEGIN IMMEDIATE')
    release.resolve()
    await reopening
    writer.exec('ROLLBACK')

    expect(jobs.get(keyFor(thread))?.jobId).toBe(second)
    expect(await execution.isCapabilityValid(`run-${second}`)).toBe(false)
    if (scenario === 'failed close') {
      expect(jobs.get(keyFor(thread))?.stopPending).toBe(true)
      await say(pipeline, thread, 'resume')
      expect(publisher.replies.at(-1)?.text).not.toBe(presentResumeConfirmed())
      provider.stop = close
      await say(pipeline, thread, 'stop')
    }
    await expect(provider.sendInput(second, 'late')).rejects.toThrow('not running')
    if (scenario !== 'queue failure') {
      expect(publisher.replies.at(-1)?.text).toBe(presentStopConfirmed())
      await say(pipeline, thread, 'resume')
    }
    const third = await start(deps, thread)
    await provider.complete(third)
    expect((await provider.result(third)).output).toBe('echo: keep')
  },
)

it.each([false, true])(
  'r12-32 reports a locked queue on reopen instead of a successful conversation (failed close %s)',
  async failedClose => {
    const { producer, pipeline, provider } = setup()
    const { pending, writer } = sharedQueue()
    const texts: string[] = []
    const progress = {
      open: async (_target: ProgressTarget, text: string) => {
        texts.push(text)
        return 'ts'
      },
      update: async () => {},
    }
    const deps = { ...producer, progress, pending }
    const thread = '332.1'
    const first = await start(deps, thread)
    await pending.append(first, 'keep')
    await say(pipeline, thread, 'stop')
    await say(pipeline, thread, 'resume')
    const opened = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    const open = provider.startJob.bind(provider)
    provider.startJob = async req => {
      const job = await open(req)
      opened.resolve()
      await release.promise
      return job
    }
    const reopening = openSandboxConversation(deps, request, targetFor(thread))
    await opened.promise
    if (failedClose) {
      provider.stop = async () => {
        throw new Error('offline')
      }
    }
    writer.exec('BEGIN IMMEDIATE')
    release.resolve()
    const outcome = await reopening
    writer.exec('ROLLBACK')
    expect(outcome.ok).toBe(false)
    expect(texts.join('\n')).toContain(failedClose ? 'Retry `stop`' : "couldn't start")
  },
)
it('r10-25 retries only deletion when SQLite was locked after provider acceptance', async () => {
  const { producer, pipeline, provider } = setup()
  const { pending, writer } = sharedQueue()
  const thread = '328.1'
  const key = queueKey(targetFor(thread))
  const deps = { ...producer, pending }
  const first = await openSandboxConversation(deps, request, targetFor(thread))
  if (!first.ok) throw new Error('open failed')
  const { conversation } = first
  await say({ ...pipeline, pending }, thread, 'one')
  await say({ ...pipeline, pending }, thread, 'two')
  await say(pipeline, thread, 'stop')
  await conversation.done
  await say(pipeline, thread, 'resume')

  const accepted = Promise.withResolvers<string>()
  const release = Promise.withResolvers<void>()
  const send = provider.sendInput.bind(provider)
  provider.sendInput = async (id, text) => {
    provider.sendInput = send
    await send(id, text)
    accepted.resolve(id)
    await release.promise
  }
  const interrupted = conversation.send('interrupted')
  const second = await accepted.promise
  await say(pipeline, thread, 'stop')
  await say(pipeline, thread, 'resume')
  writer.exec('BEGIN IMMEDIATE')
  release.resolve()
  await interrupted
  writer.exec('ROLLBACK')
  expect(await pending.listPending(key)).toEqual(['one', 'two'])
  expect((await provider.result(second)).output).toBe('echo: one')

  expect(await conversation.send('next')).toEqual({ ok: true })
  await provider.complete(conversation.jobId)
  await conversation.done
  expect((await provider.result(conversation.jobId)).output).toBe('echo: two\necho: next')
  expect(await pending.listPending(key)).toEqual([])
})

it('r10-25 never replays an input whose acceptance was lost with the response', async () => {
  const { producer, pipeline, provider } = setup()
  const { pending } = sharedQueue()
  const thread = '325.2'
  const key = queueKey(targetFor(thread))
  const deps = { ...producer, pending }
  const first = await openSandboxConversation(deps, request, targetFor(thread))
  if (!first.ok) throw new Error('open failed')
  const { conversation } = first
  await say({ ...pipeline, pending }, thread, 'one')
  await say(pipeline, thread, 'stop')
  await conversation.done
  await say(pipeline, thread, 'resume')

  const accepted = Promise.withResolvers<string>()
  const send = provider.sendInput.bind(provider)
  provider.sendInput = async (id, text) => {
    provider.sendInput = send
    await send(id, text)
    accepted.resolve(id)
    throw new InputDeliveryUnknownError()
  }
  expect((await conversation.send('next')).ok).toBe(false)
  const second = await accepted.promise
  await say(pipeline, thread, 'stop')
  await say(pipeline, thread, 'resume')

  const third = await start(deps, thread)
  await provider.complete(third)
  expect((await provider.result(second)).output).toBe('echo: one')
  expect((await provider.result(third)).output).toBe('')
  expect(await pending.listPending(key)).toEqual([])
})

it('r10-25 does not resend an accepted input after a restart lost the reservation', async () => {
  const { producer, pipeline, provider } = setup()
  const { pending, writer, reopen } = sharedQueue()
  const thread = '325.3'
  const key = queueKey(targetFor(thread))
  const deps = { ...producer, pending }
  const first = await openSandboxConversation(deps, request, targetFor(thread))
  if (!first.ok) throw new Error('open failed')
  const { conversation } = first
  await say({ ...pipeline, pending }, thread, 'one')
  await say(pipeline, thread, 'stop')
  await conversation.done
  await say(pipeline, thread, 'resume')

  const send = provider.sendInput.bind(provider)
  let second = ''
  provider.sendInput = async (id, text) => {
    await send(id, text)
    second = id
    writer.exec('BEGIN IMMEDIATE')
  }
  await conversation.send('next')
  writer.exec('ROLLBACK')
  expect(await pending.listPending(key)).toEqual(['one'])

  // A restarted process has the durable queue but no in-memory reservation.
  const restarted = { ...producer, pending: reopen() }
  await say(pipeline, thread, 'stop')
  await say(pipeline, thread, 'resume')
  const third = await start(restarted, thread)
  await provider.complete(third)
  expect((await provider.result(second)).output).toBe('echo: one')
  expect((await provider.result(third)).output).toBe('')
})

it('r10-25 preserves distinct identical queued inputs when the first acknowledgement is late', async () => {
  const { producer, pipeline, provider, jobs } = setup()
  const thread = '325.1'
  const opened = await openSandboxConversation(producer, request, targetFor(thread))
  if (!opened.ok) throw new Error('open failed')
  const { conversation } = opened
  await say(pipeline, thread, 'stop')
  await conversation.done
  jobs.set(keyFor(thread), { ...jobs.get(keyFor(thread))!, queuedInputs: ['same', 'same'] })
  await say(pipeline, thread, 'resume')
  const entered = Promise.withResolvers<string>()
  const release = Promise.withResolvers<void>()
  const send = provider.sendInput.bind(provider)
  provider.sendInput = async (id, text) => {
    provider.sendInput = send
    await send(id, text)
    entered.resolve(id)
    await release.promise
  }
  const interrupted = conversation.send('interrupted')
  const old = await entered.promise
  await say(pipeline, thread, 'stop')
  await say(pipeline, thread, 'resume')
  const next = openSandboxConversation(producer, request, targetFor(thread))
  await new Promise(resolve => setImmediate(resolve))
  release.resolve()
  await interrupted
  const fresh = await next
  if (!fresh.ok) throw new Error('reopen failed')
  await provider.complete(fresh.conversation.jobId)
  await fresh.conversation.done

  expect((await provider.result(old)).output).toBe('echo: same')
  expect((await provider.result(fresh.conversation.jobId)).output).toBe('echo: same')
  expect(jobs.get(keyFor(thread))?.queuedInputs).toEqual([])
})

it('r11-31 announces the first active follow-up while idle input drains on resume', async () => {
  const { producer, pipeline, provider, publisher } = setup()
  const pending = new SqlitePendingInputs(openTestDb())
  const thread = '331.1'
  const deps = { ...producer, pending }
  const post = (text: string) => say({ ...pipeline, pending }, thread, `${text}`)
  const notices = () => publisher.replies.filter(reply => reply.text === presentInputQueued())
  await start(deps, thread)
  await post('stop')
  await post('resume')
  await post('idle')
  expect(notices()).toHaveLength(0)

  const entered = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  const send = provider.sendInput.bind(provider)
  provider.sendInput = async (id, text) => {
    provider.sendInput = send
    entered.resolve()
    await release.promise
    await send(id, text)
  }
  const reopening = start(deps, thread)
  await entered.promise
  await post('one')
  const first = notices()
  await post('two')
  release.resolve()
  const second = await reopening
  await post('three')
  await post('stop')
  expect(first).toHaveLength(1)
  expect(notices()).toHaveLength(1)
  expect((await provider.result(second)).output).toBe('echo: idle')
  await post('resume')
  const third = await start(deps, thread)
  await post('four')
  await provider.complete(third)
  expect(notices()).toHaveLength(2)
  expect((await provider.result(third)).output).toBe('echo: one\necho: two\necho: three')
  expect(await pending.listPending(queueKey(targetFor(thread)))).toEqual(['four'])
})

it('delivers legacy channel-queued inputs in workspace order when conversation IDs collide', async () => {
  const { producer, provider } = setup()
  const pending = new SqlitePendingInputs(openTestDb())
  const threadTs = '332.1'
  const target = targetFor(threadTs)
  const other = { ...target, teamId: 'T2' }
  const legacyQueue = `${target.channelId}:${threadTs}`
  await pending.append(legacyQueue, 'first', { ...target, messageTs: '333.1' })
  await pending.append(legacyQueue, 'other workspace', { ...other, messageTs: '333.1' })
  await pending.append(legacyQueue, 'second', { ...target, messageTs: '333.2' })

  const deliver = async (destination: typeof target) => {
    const outcome = await openSandboxConversation({ ...producer, pending }, request, destination)
    if (!outcome.ok) throw new Error('expected an open conversation')
    const { conversation } = outcome
    await provider.complete(conversation.jobId)
    await conversation.done
    return (await provider.result(conversation.jobId)).output
  }
  expect.soft(await deliver(target)).toBe('echo: first\necho: second')
  expect(await deliver(other)).toBe('echo: other workspace')
})

it('r10-27 counts each input once while its queue notice is in flight', async () => {
  const { producer, pipeline, publisher, jobs } = setup()
  const thread = '326.1'
  const pending = new SqlitePendingInputs(openTestDb())
  const jobId = await start(producer, thread)
  const deps = { ...pipeline, pending }
  jobs.set(keyFor(thread), { ...jobs.get(keyFor(thread))!, queuedInputs: ['memory'] })
  await pending.append(jobId, 'legacy')
  const notice = Promise.withResolvers<void>()
  const publish = publisher.publishInThread.bind(publisher)
  publisher.publishInThread = () => notice.promise
  const queued = say(deps, thread, 'first')
  publisher.publishInThread = publish
  await say(deps, thread, 'second')
  await say(deps, thread, 'status')
  const during = publisher.replies.at(-1)?.text
  notice.resolve()
  await queued
  await say(deps, thread, 'stop')
  await say(deps, thread, 'status')
  expect(during).toContain('Pending inputs: 4')
  expect(publisher.replies.at(-1)?.text).toContain('Pending inputs: 4')
  expect(await pending.listPending(jobId)).toEqual(['legacy'])
})

it('r9-23 only clears inputs accepted by the provider', async () => {
  const { producer, pipeline, provider, jobs } = setup()
  const thread = '321.1'
  const opened = await openSandboxConversation(producer, request, targetFor(thread))
  if (!opened.ok) throw new Error('open failed')
  const { conversation } = opened
  await say(pipeline, thread, 'stop')
  await conversation.done
  jobs.set(keyFor(thread), {
    ...jobs.get(keyFor(thread))!,
    queuedInputs: ['accepted', 'retry', 'later'],
  })
  await say(pipeline, thread, 'resume')
  const send = provider.sendInput.bind(provider)
  provider.sendInput = async (id, text) => {
    if (text === 'retry') throw new Error('offline')
    await send(id, text)
  }
  expect((await conversation.send('new')).ok).toBe(false)
  expect(jobs.get(keyFor(thread))?.queuedInputs).toEqual(['retry', 'later'])
  expect(jobs.get(keyFor(thread))?.activeRunId).toBeNull()
  provider.sendInput = send
  expect((await conversation.send('again')).ok).toBe(true)
  await provider.complete(conversation.jobId)
  await conversation.done
  expect((await provider.result(conversation.jobId)).output).toBe(
    'echo: retry\necho: later\necho: again',
  )
})

it('r9-23 drains the previous session queue on reopen and keeps later messages for the next run', async () => {
  const { producer, pipeline, provider, jobs } = setup()
  const pending = new SqlitePendingInputs(openTestDb())
  const thread = '320.1'
  const deps = { ...producer, pending }
  const opened = await openSandboxConversation(deps, request, targetFor(thread))
  if (!opened.ok) throw new Error('open failed')
  const { conversation } = opened
  const previous = conversation.jobId
  await pending.append(previous, 'one')
  await pending.append(previous, 'two')
  await pending.append('another job', 'other')
  const restart = async () => {
    await say(pipeline, thread, 'stop')
    await conversation.done
    await say(pipeline, thread, 'resume')
  }
  await restart()
  const send = provider.sendInput.bind(provider)
  provider.sendInput = async (id, text) => {
    await send(id, text)
    if (text === 'one') await say({ ...pipeline, pending }, thread, 'later')
  }
  expect((await conversation.send('three')).ok).toBe(true)
  const current = conversation.jobId
  await restart()
  expect((await provider.result(current)).output).toBe('echo: one\necho: two\necho: three')
  expect(await pending.listPending(previous)).toEqual([])
  expect(await pending.listPending('another job')).toEqual(['other'])
  expect((await conversation.send('last')).ok).toBe(true)
  await provider.complete(conversation.jobId)
  await conversation.done
  expect((await provider.result(conversation.jobId)).output).toBe('echo: later\necho: last')
  expect(jobs.get(keyFor(thread))?.queuedInputs).toEqual([])
})

describe('r8-13 sends input after resume', () => {
  it.each([
    ['resume', 'stop'],
    ['stop', 'resume'],
  ])('r9-20 honors %s then %s across a rejected open and delayed reply', async (first, last) => {
    const { producer, pipeline, provider, jobs, publisher } = setup()
    const thread = '324.1'
    const startJob = provider.startJob.bind(provider)
    const pending = Promise.withResolvers<{ jobId: string }>()
    provider.startJob = () => pending.promise
    const reply = Promise.withResolvers<void>()
    const publish = publisher.publishInThread.bind(publisher)
    publisher.publishInThread = () => {
      publisher.publishInThread = publish
      return reply.promise
    }
    const opening = openSandboxConversation(producer, request, targetFor(thread))
    const before = say(pipeline, thread, `${first}`)
    const after = say(pipeline, thread, `${last}`)
    await settle()
    pending.reject(new Error('open rejected'))
    await new Promise(resolve => setImmediate(resolve))
    reply.resolve()
    await Promise.all([before, after])
    expect((await opening).ok).toBe(false)

    const stopped = last === 'stop'
    expect(jobs.get(keyFor(thread))?.blocks ?? []).toEqual(stopped ? ['manual_stop'] : [])
    expect(publisher.replies.at(-1)?.text).toBe(
      stopped ? presentStopConfirmed() : presentResumeConfirmed(),
    )
    provider.startJob = startJob
    const retry = await openSandboxConversation(producer, request, targetFor(thread))
    expect(retry.ok).toBe(!stopped)
    if (retry.ok) {
      await provider.complete(retry.conversation.jobId)
      await retry.conversation.done
    }
  })

  it('r9-20 keeps a stop requested while reopening fails until explicit resume', async () => {
    const { producer, pipeline, provider, jobs, publisher } = setup()
    const thread = '318.1'
    const opened = await openSandboxConversation(producer, request, targetFor(thread))
    if (!opened.ok) throw new Error('open failed')
    const { conversation } = opened
    await say(pipeline, thread, 'stop')
    await conversation.done
    await say(pipeline, thread, 'resume')
    const original = provider.startJob
    const reopening = Promise.withResolvers<{ jobId: string }>()
    provider.startJob = () => reopening.promise
    const sending = conversation.send('restart')
    await say(pipeline, thread, 'stop')
    reopening.reject(new Error('open failed'))
    expect((await sending).ok).toBe(false)
    provider.startJob = original

    expect(jobs.get(keyFor(thread))).toMatchObject({ activeRunId: null, blocks: ['manual_stop'] })
    expect(publisher.replies.at(-1)?.text).toBe(presentStopConfirmed())
    expect((await conversation.send('too soon')).ok).toBe(false)
    expect(provider.startedChannels).toHaveLength(1)
    await say(pipeline, thread, 'resume')
    expect((await conversation.send('retry')).ok).toBe(true)
    await provider.complete(conversation.jobId)
    await conversation.done
  })

  it('opens a fresh authorized run lazily and keeps the conversation stoppable', async () => {
    const { producer, pipeline, provider, jobs, execution } = setup()
    const thread = '313.1'
    const opened = await openSandboxConversation(producer, request, targetFor(thread))
    if (!opened.ok) throw new Error('open failed')
    const { conversation } = opened
    const oldJob = conversation.jobId
    const oldRun = jobs.get(keyFor(thread))!.activeRunId!
    await say(pipeline, thread, 'stop')
    await conversation.done
    expect((await conversation.send('still blocked')).ok).toBe(false)
    await say(pipeline, thread, 'resume')
    expect(provider.startedChannels).toHaveLength(1)

    expect(await conversation.send('new work')).toEqual({ ok: true })
    const fresh = jobs.get(keyFor(thread))!
    expect(fresh.jobId).not.toBe(oldJob)
    expect(conversation.jobId).toBe(fresh.jobId)
    expect(await execution.isCapabilityValid(oldRun)).toBe(false)
    expect(await execution.isCapabilityValid(fresh.activeRunId!)).toBe(true)
    expect(await conversation.send('follow up')).toEqual({ ok: true })
    expect(provider.startedChannels).toHaveLength(2)
    await say(pipeline, thread, 'stop')
    await conversation.done
    expect(provider.stopped).toEqual([oldJob, fresh.jobId])
    expect((await provider.result(fresh.jobId!)).output).toBe('echo: new work\necho: follow up')
    expect(await execution.isCapabilityValid(fresh.activeRunId!)).toBe(false)
  })

  it('does not reopen while another block remains or after natural completion', async () => {
    const { producer, pipeline, provider, jobs } = setup()
    const thread = '314.1'
    const opened = await openSandboxConversation(producer, request, targetFor(thread))
    if (!opened.ok) throw new Error('open failed')
    const { conversation } = opened
    jobs.set(keyFor(thread), { ...jobs.get(keyFor(thread))!, blocks: ['budget'] })
    await say(pipeline, thread, 'stop')
    await conversation.done
    await say(pipeline, thread, 'resume')
    expect((await conversation.send('blocked')).ok).toBe(false)
    expect(provider.startedChannels).toHaveLength(1)
    jobs.set(keyFor(thread), { ...jobs.get(keyFor(thread))!, blocks: [] })
    expect((await conversation.send('ready')).ok).toBe(true)
    await provider.complete(conversation.jobId)
    await conversation.done
    expect((await conversation.send('late')).ok).toBe(false)
    expect(provider.startedChannels).toHaveLength(2)
  })
})

it('r8-14 revokes a conversation run after natural completion', async () => {
  const { producer, provider, jobs, execution } = setup()
  const opened = await openSandboxConversation(producer, request, targetFor('315.1'))
  if (!opened.ok) throw new Error('open failed')
  const run = jobs.get(keyFor('315.1'))!.activeRunId!
  expect(await execution.isCapabilityValid(run)).toBe(true)
  await provider.complete(opened.conversation.jobId)
  await opened.conversation.done
  expect(await execution.isCapabilityValid(run)).toBe(false)
})

it('r8-14 refuses input when the run no longer has a valid capability', async () => {
  const { producer, pipeline, jobs, execution } = setup()
  const opened = await openSandboxConversation(producer, request, targetFor('316.1'))
  if (!opened.ok) throw new Error('open failed')
  await execution.revokeCapability(jobs.get(keyFor('316.1'))!.activeRunId!)
  expect((await opened.conversation.send('late')).ok).toBe(false)
  await say(pipeline, '316.1', 'stop')
  await opened.conversation.done
})
