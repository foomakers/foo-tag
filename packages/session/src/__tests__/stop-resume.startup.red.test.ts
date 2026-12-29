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
  presentNothingToResume,
  presentResumeConfirmed,
  presentStopConfirmed,
  type ProgressSink,
} from '@learnn/collaboration'
import { FakeGitHubBacklogApi } from '@learnn/connectors/test-utils'
import {
  InMemoryFakeSandboxProvider,
  InMemoryRunCapabilityStore,
} from '@learnn/execution/test-utils'
import type { StartJobRequest } from '@learnn/execution'
import { handleMention, type JobStore, type MentionPipelineDeps } from '../pipeline.js'
import { openSandboxConversation, type SandboxConversationDeps } from '../sandbox-conversation.js'
import type { JobState } from '../stop-resume.js'
import { scriptCoordinator } from '../test-utils/index.js'

/**
 * Round 3 findings (real producer + real pipeline):
 *  - r2-4: a resume sent while `startJob` is pending must honour the starting run.
 *  - r2-5: a failing `provider.stop` during startup must keep the started job tracked.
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

/** Provider whose first `startJob` is held until `release()`; `stop` can be made to reject. */
class GatedProvider extends InMemoryFakeSandboxProvider {
  readonly stopped: string[] = []
  failStop = false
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
    if (this.failStop) throw new Error('close failed')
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

function setup() {
  const provider = new GatedProvider()
  const jobs = new MapJobStore()
  const execution = new InMemoryRunCapabilityStore()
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
  return { provider, jobs, publisher, producer, pipeline }
}

let seq = 0
const say = (pipeline: MentionPipelineDeps, threadTs: string, text: string) =>
  handleMention(
    pipeline,
    makeChannelMessage({ userId: 'U_ALICE', ts: threadTs, eventId: `Esu-${++seq}`, text }),
  )

describe('resume during startup honours the starting run (finding r2-4)', () => {
  it('r2-4-w1: stop → resume → release: resume is not "nothing to resume"; a confirmed resume leaves no manual_stop', async () => {
    const { provider, jobs, publisher, producer, pipeline } = setup()
    provider.hold()
    const opening = openSandboxConversation(producer, request, targetFor('900.1'))
    await tick()
    await say(pipeline, '900.1', 'stop')
    await say(pipeline, '900.1', 'resume')
    const resumeReply = publisher.replies.at(-1)?.text
    provider.release()
    await opening

    expect(resumeReply).not.toBe(presentNothingToResume())
    if (resumeReply === presentResumeConfirmed()) {
      expect(jobs.get(keyFor('900.1'))?.blocks).not.toContain('manual_stop')
      expect(provider.stopped).toEqual([])
    }
  })

  it('r2-4-c1: control — stop → release without resume registers the job with manual_stop and stops the provider', async () => {
    const { provider, jobs, publisher, producer, pipeline } = setup()
    provider.hold()
    const opening = openSandboxConversation(producer, request, targetFor('901.1'))
    await tick()
    await say(pipeline, '901.1', 'stop')
    provider.release()
    const outcome = await opening
    if (!outcome.ok) throw new Error('expected an open conversation')

    expect(publisher.replies.at(-1)?.text).toBe(presentStopConfirmed())
    expect(jobs.get(keyFor('901.1'))?.blocks).toContain('manual_stop')
    expect(provider.stopped).toContain(outcome.conversation.jobId)
  })

  it('r2-4-c2: control — resume with no stop during startup replies nothing-to-resume', async () => {
    const { provider, jobs, publisher, producer, pipeline } = setup()
    provider.hold()
    const opening = openSandboxConversation(producer, request, targetFor('902.1'))
    await tick()
    await say(pipeline, '902.1', 'resume')
    provider.release()
    await opening

    expect(publisher.replies.at(-1)?.text).toBe(presentNothingToResume())
    expect(jobs.get(keyFor('902.1'))?.blocks).toEqual([])
  })
})

describe('a failing provider.stop during startup keeps the started job tracked (finding r2-5)', () => {
  it('r2-5-w1: stop → release (provider.stop rejects) → job tracked with jobId + manual_stop, no open-failed notice, later stop not job-closed', async () => {
    const { provider, jobs, publisher, producer, pipeline } = setup()
    provider.failStop = true
    provider.hold()
    const opening = openSandboxConversation(producer, request, targetFor('910.1'))
    await tick()
    await say(pipeline, '910.1', 'stop')
    expect(publisher.replies.map(r => r.text)).not.toContain(presentStopConfirmed())
    provider.release()
    const outcome = await opening

    const tracked = jobs.get(keyFor('910.1'))
    if (!tracked) throw new Error('lost job')
    expect(tracked.jobId).toBeDefined()
    expect(tracked.blocks).toContain('manual_stop')
    expect(tracked.activeRunId).toBeTruthy()
    if (!outcome.ok) throw new Error('lost the live session')
    expect((await outcome.conversation.send('blocked')).ok).toBe(false)
    await say(pipeline, '910.1', 'resume')
    expect(jobs.get(keyFor('910.1'))).toEqual(tracked)
    expect(publisher.replies.at(-1)?.text).not.toBe(presentResumeConfirmed())

    await say(pipeline, '910.1', 'stop')
    expect(publisher.replies.map(r => r.text)).not.toContain(presentStopConfirmed())
    expect(publisher.replies.at(-1)?.text).not.toBe(presentAlreadyStopped())
    expect(provider.stopped).toEqual([tracked.jobId, tracked.jobId])

    provider.failStop = false
    await say(pipeline, '910.1', 'stop')
    expect(provider.stopped).toHaveLength(3)
    expect(publisher.replies.at(-1)?.text).toBe(presentStopConfirmed())
    expect(jobs.get(keyFor('910.1'))).toMatchObject({ activeRunId: null })
    await outcome.conversation.done
    await say(pipeline, '910.1', 'stop')
    expect(publisher.replies.at(-1)?.text).toBe(presentAlreadyStopped())
  })

  it('r2-5-c1: control — a failing provider.stop with no stop requested never touches the job', async () => {
    const { provider, jobs, producer } = setup()
    provider.failStop = true
    provider.hold()
    const opening = openSandboxConversation(producer, request, targetFor('911.1'))
    await tick()
    provider.release()
    const outcome = await opening
    if (!outcome.ok) throw new Error('expected an open conversation')

    expect(provider.stopped).toEqual([])
    expect(jobs.get(keyFor('911.1'))?.blocks).toEqual([])
    expect(jobs.get(keyFor('911.1'))?.jobId).toBe(outcome.conversation.jobId)
  })
})
