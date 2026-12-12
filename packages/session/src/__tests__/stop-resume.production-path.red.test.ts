import { describe, it, expect } from 'vitest'
import { openTestDb, makeTestConfig } from '@learnn/shared/test-utils'
import { createLogger } from '@learnn/shared'
import {
  SqliteInputStore,
  presentError,
  presentJobClosed,
  presentResumeConfirmed,
  presentStopConfirmed,
  type ProgressSink,
  type ProgressTarget,
} from '@learnn/collaboration'
import { FakeGitHubBacklogApi } from '@learnn/connectors/test-utils'
import {
  InMemoryFakeSandboxProvider,
  InMemoryRunCapabilityStore,
} from '@learnn/execution/test-utils'
import type { RunCapability } from '@learnn/execution'
import { FakeSlackPublisher, makeMentionEvent } from '@learnn/slack/test-utils'
import { handleMention, type MentionPipelineDeps } from '../pipeline.js'
import { openSandboxConversation, type SandboxConversationDeps } from '../sandbox-conversation.js'
import type { JobState } from '../stop-resume.js'
import { FakeSkillExecutor, scriptCoordinator } from '../test-utils/index.js'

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
const ALLOWLIST = ['U_ALICE'] as const
const request = { channelId: 'C_LEARNN_TAG', repo: 'learnn-com/learnn-tag', prompt: 'do it' }
const targetFor = (threadTs: string): ProgressTarget => ({ channelId: 'C_LEARNN_TAG', threadTs })

function setup(execution: InMemoryRunCapabilityStore = new InMemoryRunCapabilityStore()): {
  provider: SpyProvider
  jobs: MapJobStore
  execution: InMemoryRunCapabilityStore
  publisher: FakeSlackPublisher
  producer: ProducerDeps
  pipeline: StopDeps
} {
  const provider = new SpyProvider()
  const jobs = new MapJobStore()
  const publisher = new FakeSlackPublisher()
  const producer: ProducerDeps = { provider, progress: new NullSink(), logger, jobs, execution }
  const pipeline: StopDeps = {
    config: makeTestConfig(),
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
    makeMentionEvent({ userId: 'U_ALICE', ts: threadTs, eventId: `Ev-${++seq}`, text }),
  )

async function start(producer: ProducerDeps, threadTs: string): Promise<string> {
  const outcome = await openSandboxConversation(producer, request, targetFor(threadTs))
  if (!outcome.ok) throw new Error('expected an open conversation')
  return outcome.conversation.jobId
}

describe('stop on a job started through the real producer (finding r0-1)', () => {
  it('r0-1-w1: starting a conversation registers an open JobState and issues the run capability', async () => {
    const { jobs, execution, producer } = setup()
    await start(producer, '300.1')

    const job = jobs.get('300.1')
    expect(job?.status).toBe('open')
    expect(job?.activeRunId).not.toBeNull()
    expect(await execution.isCapabilityValid(job?.activeRunId ?? '')).toBe(true)
  })

  it('r0-1-w2: `stop` after a real start stops via the provider, revokes, blocks, confirms', async () => {
    const { provider, jobs, execution, publisher, producer, pipeline } = setup()
    const jobId = await start(producer, '301.1')
    const runId = jobs.get('301.1')?.activeRunId ?? ''

    await say(pipeline, '301.1', '<@U_BOT> stop')

    expect(provider.stopped).toEqual([jobId])
    expect((await provider.result(jobId)).status).toBe('stopped')
    expect(await execution.isCapabilityValid(runId)).toBe(false)
    expect(jobs.get('301.1')?.blocks).toContain('manual_stop')
    expect(publisher.replies.at(-1)?.text).toBe(presentStopConfirmed())
  })

  it('r0-1-w3: `resume` after a real start + stop lifts manual_stop and confirms', async () => {
    const { jobs, publisher, producer, pipeline } = setup()
    await start(producer, '302.1')
    expect(jobs.get('302.1')?.status).toBe('open')
    await say(pipeline, '302.1', '<@U_BOT> stop')
    await say(pipeline, '302.1', '<@U_BOT> resume')

    expect(jobs.get('302.1')?.blocks).not.toContain('manual_stop')
    expect(publisher.replies.at(-1)?.text).toBe(presentResumeConfirmed())
  })

  it('stop after resume blocks the idle job without stopping the old provider job again', async () => {
    const { provider, jobs, publisher, producer, pipeline } = setup()
    const jobId = await start(producer, '308.1')
    await say(pipeline, '308.1', '<@U_BOT> stop')
    await say(pipeline, '308.1', '<@U_BOT> resume')
    expect(jobs.get('308.1')).toMatchObject({ jobId, activeRunId: null, blocks: [] })

    await say(pipeline, '308.1', '<@U_BOT> stop')

    expect(provider.stopped).toEqual([jobId])
    expect(jobs.get('308.1')?.blocks).toContain('manual_stop')
    expect(publisher.replies.at(-1)?.text).toBe(presentStopConfirmed())
  })

  it('r0-1-w4: a failed revoke is fail-closed — provider NOT stopped, no block, error reply', async () => {
    const { provider, jobs, publisher, producer, pipeline } = setup(new FailingRevokeStore())
    await start(producer, '303.1')
    expect(jobs.get('303.1')?.status).toBe('open')

    await say(pipeline, '303.1', '<@U_BOT> stop')

    expect(provider.stopped).toEqual([])
    expect(jobs.get('303.1')?.blocks).not.toContain('manual_stop')
    expect(publisher.replies.at(-1)?.text).toBe(presentError(pipeline.config.slack.botName))
  })

  it('reports an error without stopping or blocking when capability verification rejects', async () => {
    const { provider, jobs, execution, publisher, producer, pipeline } = setup()
    await start(producer, '309.1')
    execution.isCapabilityValid = async () => {
      throw new Error('capability verification failed')
    }

    await say(pipeline, '309.1', '<@U_BOT> stop')

    expect(provider.stopped).toEqual([])
    expect(jobs.get('309.1')?.blocks).not.toContain('manual_stop')
    expect(publisher.replies.at(-1)?.text).toBe(presentError(pipeline.config.slack.botName))
  })

  it('r0-1-w5: stopping one thread leaves another started thread running', async () => {
    const { provider, jobs, execution, producer, pipeline } = setup()
    await start(producer, '304.1')
    const otherJob = await start(producer, '304.2')
    const otherRun = jobs.get('304.2')?.activeRunId ?? ''
    expect(otherRun).not.toBe('')

    await say(pipeline, '304.1', '<@U_BOT> stop')

    expect(provider.stopped).not.toContain(otherJob)
    expect(await execution.isCapabilityValid(otherRun)).toBe(true)
    expect(jobs.get('304.2')?.blocks).toEqual([])
  })

  it('r0-1-finished: a job whose session already finished leaves `open`; a later stop is job-closed', async () => {
    const { provider, jobs, publisher, producer, pipeline } = setup()
    const outcome = await openSandboxConversation(producer, request, targetFor('307.1'))
    if (!outcome.ok) throw new Error('expected an open conversation')
    await provider.complete(outcome.conversation.jobId)
    await outcome.conversation.done

    expect(['done', 'closed']).toContain(jobs.get('307.1')?.status)
    await say(pipeline, '307.1', '<@U_BOT> stop')

    expect(provider.stopped).toEqual([])
    expect(publisher.replies.at(-1)?.text).toBe(presentJobClosed())
  })

  it('r0-1-c1: control — `stop` in a thread with no started job replies job-closed, stops nothing', async () => {
    const { provider, publisher, pipeline } = setup()
    await say(pipeline, '305.1', '<@U_BOT> stop')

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
    expect(jobs.get('306.1')).toBeNull()
  })
})

it('r8-10 checks every job block before dispatch and preserves queued inputs', async () => {
  const { producer, pipeline, jobs, publisher } = setup()
  const executor = new FakeSkillExecutor()
  const refine = {
    name: 'refine',
    path: '.agents/skills/refine/SKILL.md',
    frontmatter: { name: 'refine', description: 'refine', connectors: [], levels: [] },
  }
  pipeline.commands = { skills: { runnable: [refine], errors: [] }, executor }
  const thread = '310.1'
  await start(producer, thread)
  await say(pipeline, thread, '<@U_BOT> stop')
  const stopped = jobs.get(thread)!
  const run = () => say(pipeline, thread, '<@U_BOT> run refine: story 28')
  await run()
  expect(executor.invocations).toHaveLength(0)
  expect(publisher.replies.at(-1)?.text).toMatch(/blocked/i)

  for (const block of ['budget', 'policy', 'question', 'uncertain_operation'] as const) {
    jobs.set(thread, { ...stopped, blocks: ['manual_stop', block], queuedInputs: ['keep'] })
    await say(pipeline, thread, '<@U_BOT> resume')
    await run()
    expect(executor.invocations).toHaveLength(0)
    expect(jobs.get(thread)).toMatchObject({ blocks: [block], queuedInputs: ['keep'] })
  }

  jobs.set(thread, stopped)
  await say(pipeline, thread, '<@U_BOT> resume')
  await run()
  expect(executor.invocations).toHaveLength(1)
})
