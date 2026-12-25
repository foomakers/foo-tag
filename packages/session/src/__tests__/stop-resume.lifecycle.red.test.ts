import { describe, it, expect } from 'vitest'
import { jobKey } from '../job-key.js'
import {
  makeTestConfig,
  FakeConversationPublisher,
  makeChannelMessage,
  withChannels,
} from '@learnn/shared/test-utils'
import { openTestDb, SqliteInputStore } from '@learnn/storage-sqlite'
import { createLogger } from '@learnn/shared'
import {
  presentAlreadyStopped,
  presentJobClosed,
  presentResumeConfirmed,
  presentResumeStillBlocked,
  presentStopConfirmed,
  type ProgressSink,
} from '@learnn/collaboration'
import { FakeGitHubBacklogApi } from '@learnn/connectors/test-utils'
import {
  InMemoryFakeSandboxProvider,
  InMemoryRunCapabilityStore,
} from '@learnn/execution/test-utils'
import type { RunCapability, StartJobRequest } from '@learnn/execution'
import { handleMention, type JobStore, type MentionPipelineDeps } from '../pipeline.js'
import { openSandboxConversation, type SandboxConversationDeps } from '../sandbox-conversation.js'
import type { JobState } from '../stop-resume.js'
import { scriptCoordinator } from '../test-utils/index.js'

/**
 * Round 2 findings (real producer + real pipeline, no hand-seeded state):
 *  - r1-2: a stopped job must not become terminal `done` when its stream ends.
 *  - r1-3: a stop sent while `startJob` is pending must not be lost.
 */

class MapJobStore implements JobStore {
  private readonly map = new Map<string, JobState>()
  get(threadTs: string): JobState | null {
    return this.map.get(threadTs) ?? null
  }
  set(threadTs: string, job: JobState): void {
    this.map.set(threadTs, job)
  }
}

class SpyStore extends InMemoryRunCapabilityStore {
  readonly issued: string[] = []
  override issue(capability: RunCapability, grants?: readonly string[]): void {
    this.issued.push(capability.runId)
    super.issue(capability, grants)
  }
}

/** Provider whose first `startJob` is held until `release()`. */
class GatedProvider extends InMemoryFakeSandboxProvider {
  readonly stopped: string[] = []
  private gate: (() => void) | null = null
  private armed = false
  hold(): void {
    this.armed = true
  }
  release(): void {
    this.gate?.()
  }
  override async startJob(request: StartJobRequest): Promise<{ jobId: string }> {
    if (this.armed) {
      this.armed = false
      await new Promise<void>(resolve => {
        this.gate = resolve
      })
    }
    return super.startJob(request)
  }
  override async stop(jobId: string): Promise<void> {
    this.stopped.push(jobId)
    await super.stop(jobId)
  }
}

/** Provider whose `stop` returns at once and ends the stream only on `endStream()` (Managed Agents: 'stopped' arrives later). */
class DeferredStopProvider extends InMemoryFakeSandboxProvider {
  override async stop(): Promise<void> {}
  async endStream(jobId: string): Promise<void> {
    await super.stop(jobId)
  }
}

class NullSink implements ProgressSink {
  async open(): Promise<string> {
    return 'ts'
  }
  async update(): Promise<void> {}
}

const logger = createLogger('silent')
const request = { channelId: 'C_FOO_TAG', repo: 'foomakers/foo-tag', prompt: 'do it' }
const targetFor = (threadTs: string) => ({ teamId: 'T1', channelId: 'C_FOO_TAG', threadTs })
const keyFor = (threadTs: string) => jobKey(targetFor(threadTs))
const tick = (): Promise<void> => new Promise(resolve => setTimeout(resolve, 20))

function setupWith<P extends InMemoryFakeSandboxProvider>(provider: P) {
  const jobs = new MapJobStore()
  const execution = new SpyStore()
  const publisher = new FakeConversationPublisher()
  const producer: SandboxConversationDeps = {
    provider,
    progress: new NullSink(),
    logger,
    jobs,
    execution,
  }
  const pipeline: MentionPipelineDeps = {
    ...withChannels(makeTestConfig()),
    allowlist: { isAllowed: () => true },
    inputs: new SqliteInputStore(openTestDb()),
    anthropic: scriptCoordinator({ verdict: { verdict: 'answerable', confidence: 'high' } }),
    publisher,
    backlog: new FakeGitHubBacklogApi({ issues: [] }),
    logger,
    execution,
    jobs,
    commandAllowlist: ['U_ALICE'],
    provider,
  }
  return { provider, jobs, execution, publisher, producer, pipeline }
}

const setup = () => setupWith(new GatedProvider())

let seq = 0
const say = (pipeline: MentionPipelineDeps, threadTs: string, text: string) =>
  handleMention(
    pipeline,
    makeChannelMessage({ userId: 'U_ALICE', ts: threadTs, eventId: `Evl-${++seq}`, text }),
  )

describe('stopped job stays stopped after its stream ends (finding r1-2)', () => {
  it('r1-2-w1: start → stop → done → stop replies already-stopped, not job-closed', async () => {
    const { jobs, publisher, producer, pipeline } = setup()
    const outcome = await openSandboxConversation(producer, request, targetFor('600.1'))
    if (!outcome.ok) throw new Error('expected an open conversation')
    await say(pipeline, '600.1', 'stop')
    await outcome.conversation.done

    expect(jobs.get(keyFor('600.1'))?.blocks).toContain('manual_stop')
    await say(pipeline, '600.1', 'stop')

    expect(publisher.replies.at(-1)?.text).toBe(presentAlreadyStopped())
  })

  it('r1-2-w2: start → stop → done → resume never claims a terminal job can be worked again', async () => {
    const { jobs, publisher, producer, pipeline } = setup()
    const outcome = await openSandboxConversation(producer, request, targetFor('601.1'))
    if (!outcome.ok) throw new Error('expected an open conversation')
    await say(pipeline, '601.1', 'stop')
    await outcome.conversation.done
    await say(pipeline, '601.1', 'resume')

    const status = jobs.get(keyFor('601.1'))?.status
    if (status !== 'open') {
      expect(publisher.replies.at(-1)?.text).not.toBe(presentResumeConfirmed())
    }
  })

  it('r1-2-c1: control — stopped job keeps manual_stop and never gets an active run after done', async () => {
    const { jobs, producer, pipeline } = setup()
    const outcome = await openSandboxConversation(producer, request, targetFor('602.1'))
    if (!outcome.ok) throw new Error('expected an open conversation')
    await say(pipeline, '602.1', 'stop')
    await outcome.conversation.done

    expect(jobs.get(keyFor('602.1'))?.blocks).toContain('manual_stop')
    expect(jobs.get(keyFor('602.1'))?.activeRunId).toBeNull()
  })

  it('r1-2-c2: control — natural completion (no stop) is terminal and a later stop is job-closed', async () => {
    const { provider, jobs, publisher, producer, pipeline } = setup()
    const outcome = await openSandboxConversation(producer, request, targetFor('603.1'))
    if (!outcome.ok) throw new Error('expected an open conversation')
    await provider.complete(outcome.conversation.jobId)
    await outcome.conversation.done
    await say(pipeline, '603.1', 'stop')

    expect(jobs.get(keyFor('603.1'))?.status).toBe('done')
    expect(publisher.replies.at(-1)?.text).toBe(presentJobClosed())
  })
})

describe('stop during startup is honoured (finding r1-3)', () => {
  it.each(['no stop', 'stop', 'stop and resume'])(
    'r9-21 preserves a concurrent budget block before issuing grants with %s',
    async control => {
      const { provider, jobs, execution, publisher, producer, pipeline } = setup()
      const thread = '703.1'
      provider.hold()
      const opening = openSandboxConversation(producer, request, targetFor(thread))
      jobs.set(keyFor(thread), {
        status: 'open',
        activeRunId: null,
        blocks: ['budget'],
        queuedInputs: ['later'],
      })
      if (control !== 'no stop') await say(pipeline, thread, 'stop')
      if (control === 'stop and resume') await say(pipeline, thread, 'resume')
      await tick()
      provider.release()
      const opened = await opening
      if (control === 'stop') await say(pipeline, thread, 'resume')

      expect(execution.issued).toEqual([])
      expect(provider.stopped).toHaveLength(1)
      expect(jobs.get(keyFor(thread))).toMatchObject({
        activeRunId: null,
        blocks: ['budget'],
        queuedInputs: ['later'],
      })
      if (control !== 'no stop')
        expect(publisher.replies.at(-1)?.text).toBe(presentResumeStillBlocked())
      if (opened.ok) {
        expect((await opened.conversation.send('blocked')).ok).toBe(false)
        await opened.conversation.done
      }
    },
  )

  it('r1-3-w1: stop while startJob is pending → manual_stop, revoked, provider stopped, confirmed', async () => {
    const { provider, jobs, execution, publisher, producer, pipeline } = setup()
    provider.hold()
    const opening = openSandboxConversation(producer, request, targetFor('700.1'))
    await tick()
    const stopping = say(pipeline, '700.1', 'stop')
    await tick()
    provider.release()
    const outcome = await opening
    await stopping
    if (!outcome.ok) throw new Error('expected an open conversation')

    const texts = publisher.replies.map(reply => reply.text)
    expect(texts).toContain(presentStopConfirmed())
    expect(texts).not.toContain(presentJobClosed())
    expect(jobs.get(keyFor('700.1'))?.blocks).toContain('manual_stop')
    expect(provider.stopped).toContain(outcome.conversation.jobId)
    for (const runId of execution.issued) {
      expect(await execution.isCapabilityValid(runId)).toBe(false)
    }
  })

  it('r1-3-w2: stop during startup → release → stream end → second stop already-stopped, resume never falsely confirmed', async () => {
    const { provider, jobs, publisher, producer, pipeline } = setup()
    provider.hold()
    const opening = openSandboxConversation(producer, request, targetFor('702.1'))
    await tick()
    const stopping = say(pipeline, '702.1', 'stop')
    await tick()
    provider.release()
    const outcome = await opening
    await stopping
    if (!outcome.ok) throw new Error('expected an open conversation')
    await provider.complete(outcome.conversation.jobId) // no-op when the stop already ended it
    await outcome.conversation.done

    expect(jobs.get(keyFor('702.1'))?.blocks).toContain('manual_stop')
    await say(pipeline, '702.1', 'stop')
    expect(publisher.replies.at(-1)?.text).toBe(presentAlreadyStopped())
    expect(jobs.get(keyFor('702.1'))?.blocks).toContain('manual_stop')

    await say(pipeline, '702.1', 'resume')
    if (jobs.get(keyFor('702.1'))?.status !== 'open') {
      expect(publisher.replies.at(-1)?.text).not.toBe(presentResumeConfirmed())
    }
  })

  it('r1-3-c1: control — a stop in another thread during startup leaves the starting job running', async () => {
    const { provider, jobs, execution, publisher, producer, pipeline } = setup()
    provider.hold()
    const opening = openSandboxConversation(producer, request, targetFor('701.1'))
    await tick()
    await say(pipeline, '701.2', 'stop')
    provider.release()
    const outcome = await opening
    if (!outcome.ok) throw new Error('expected an open conversation')

    expect(publisher.replies.at(-1)?.text).toBe(presentJobClosed())
    expect(provider.stopped).toEqual([])
    expect(jobs.get(keyFor('701.1'))?.blocks).toEqual([])
    expect(jobs.get(keyFor('701.1'))?.status).toBe('open')
    expect(await execution.isCapabilityValid(jobs.get(keyFor('701.1'))?.activeRunId ?? '')).toBe(
      true,
    )
  })
})

describe('a resume before the stopped run stream ends keeps the job open (finding r1-2, revision 2)', () => {
  it('r1-2-w3: start → stop → resume → stream ends → done → stop is not job-closed, job stays open', async () => {
    const provider = new DeferredStopProvider()
    const { jobs, publisher, producer, pipeline } = setupWith(provider)
    const outcome = await openSandboxConversation(producer, request, targetFor('800.1'))
    if (!outcome.ok) throw new Error('expected an open conversation')
    await say(pipeline, '800.1', 'stop')
    await say(pipeline, '800.1', 'resume')
    expect(publisher.replies.at(-1)?.text).toBe(presentResumeConfirmed())
    await provider.endStream(outcome.conversation.jobId)
    await outcome.conversation.done

    expect(jobs.get(keyFor('800.1'))?.status).toBe('open')
    await say(pipeline, '800.1', 'stop')
    expect(publisher.replies.at(-1)?.text).not.toBe(presentJobClosed())
    expect(publisher.replies.at(-1)?.text).toBe(presentStopConfirmed())
  })

  it('r1-2-c3: control — start → stop → stream ends later → done keeps job open with manual_stop', async () => {
    const provider = new DeferredStopProvider()
    const { jobs, publisher, producer, pipeline } = setupWith(provider)
    const outcome = await openSandboxConversation(producer, request, targetFor('801.1'))
    if (!outcome.ok) throw new Error('expected an open conversation')
    await say(pipeline, '801.1', 'stop')
    await provider.endStream(outcome.conversation.jobId)
    await outcome.conversation.done

    expect(jobs.get(keyFor('801.1'))?.status).toBe('open')
    expect(jobs.get(keyFor('801.1'))?.blocks).toContain('manual_stop')
    await say(pipeline, '801.1', 'stop')
    expect(publisher.replies.at(-1)?.text).toBe(presentAlreadyStopped())
  })
})
