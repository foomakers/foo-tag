import { describe, it, expect } from 'vitest'
import { makeTestConfig } from '@learnn/shared/test-utils'
import { createLogger } from '@learnn/shared'
import {
  SqliteInputStore,
  presentAlreadyStopped,
  presentStopConfirmed,
  type ProgressSink,
  type ProgressTarget,
} from '@learnn/collaboration'
import { FakeGitHubBacklogApi } from '@learnn/connectors/test-utils'
import {
  InMemoryFakeSandboxProvider,
  InMemoryRunCapabilityStore,
} from '@learnn/execution/test-utils'
import type { StartJobRequest } from '@learnn/execution'
import { FakeSlackPublisher, makeMentionEvent } from '@learnn/slack/test-utils'
import { handleMention, type JobStore, type MentionPipelineDeps } from '../pipeline.js'
import { openSandboxConversation, type SandboxConversationDeps } from '../sandbox-conversation.js'
import type { JobState } from '../stop-resume.js'
import { scriptCoordinator } from '../test-utils/index.js'
import { openTestDb } from '@learnn/storage-sqlite'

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

class RecordingSink implements ProgressSink {
  readonly texts: string[] = []
  async open(_target: ProgressTarget, text: string): Promise<string> {
    this.texts.push(text)
    return 'ts'
  }
  async update(_target: ProgressTarget, _ts: string, text: string): Promise<void> {
    this.texts.push(text)
  }
}

const logger = createLogger('silent')
const request = { channelId: 'C_LEARNN_TAG', repo: 'learnn-com/learnn-tag', prompt: 'do it' }
const targetFor = (threadTs: string): ProgressTarget => ({ channelId: 'C_LEARNN_TAG', threadTs })
const tick = (): Promise<void> => new Promise(resolve => setTimeout(resolve, 20))

function setup() {
  const provider = new GatedProvider()
  const jobs = new MapJobStore()
  const execution = new InMemoryRunCapabilityStore()
  const publisher = new FakeSlackPublisher()
  const sink = new RecordingSink()
  const producer: SandboxConversationDeps = {
    provider,
    progress: sink,
    logger,
    jobs,
    execution,
  }
  const pipeline: MentionPipelineDeps = {
    config: makeTestConfig(),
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
  return { provider, jobs, publisher, sink, producer, pipeline }
}

let seq = 0
const say = (pipeline: MentionPipelineDeps, threadTs: string, text: string) =>
  handleMention(
    pipeline,
    makeMentionEvent({ userId: 'U_ALICE', ts: threadTs, eventId: `Esu-${++seq}`, text }),
  )

/**
 * Round 4 finding r2-5 (remaining): a failed provider.stop during startup must be
 * retryable, or the thread must never be told to retry. Real producer + real pipeline.
 */

const promisesRetry = (texts: readonly string[]): boolean =>
  texts.some(text => /try again|retry/i.test(text))

async function stopDuringStartupThenRetry(opts: { retryHealthy: boolean; thread: string }) {
  const ctx = setup()
  const { provider, publisher, sink, producer, pipeline } = ctx
  provider.failStop = true
  provider.hold()
  const opening = openSandboxConversation(producer, request, targetFor(opts.thread))
  await tick()
  await say(pipeline, opts.thread, '<@U_BOT> stop')
  provider.release()
  const outcome = await opening
  if (!outcome.ok) throw new Error('expected an open conversation')
  provider.failStop = !opts.retryHealthy
  const callsBefore = provider.stopped.length
  await say(pipeline, opts.thread, '<@U_BOT> stop')
  const promised = promisesRetry([
    ...sink.texts,
    ...publisher.replies.slice(0, -1).map(reply => reply.text),
  ])
  return {
    ...ctx,
    jobId: outcome.conversation.jobId,
    promised,
    callsBefore,
    lastReply: publisher.replies.at(-1)?.text,
  }
}

describe('a startup-path stop failure is retryable or never promises a retry (finding r2-5)', () => {
  it('r2-5-w2: stop → release (stop rejects) → stop (stop succeeds): a promised retry really calls provider.stop again', async () => {
    const r = await stopDuringStartupThenRetry({ retryHealthy: true, thread: '950.1' })
    expect(r.callsBefore).toBe(1)
    if (r.promised) {
      expect(r.provider.stopped).toEqual([r.jobId, r.jobId])
      expect(r.lastReply).not.toBe(presentAlreadyStopped())
    }
  })

  it('r2-5-w3: stop → release (stop rejects) → stop (rejects again): a promised retry is attempted and never reported as a success', async () => {
    const r = await stopDuringStartupThenRetry({ retryHealthy: false, thread: '951.1' })
    if (r.promised) expect(r.provider.stopped).toEqual([r.jobId, r.jobId])
    expect(r.lastReply).not.toBe(presentStopConfirmed())
  })

  it('r2-5-c3: control — a healthy provider.stop during startup is called once; a later stop is already-stopped and does not stop again', async () => {
    const { provider, publisher, producer, pipeline } = setup()
    provider.hold()
    const opening = openSandboxConversation(producer, request, targetFor('952.1'))
    await tick()
    await say(pipeline, '952.1', '<@U_BOT> stop')
    provider.release()
    const outcome = await opening
    if (!outcome.ok) throw new Error('expected an open conversation')
    await say(pipeline, '952.1', '<@U_BOT> stop')

    expect(provider.stopped).toEqual([outcome.conversation.jobId])
    expect(publisher.replies.at(-1)?.text).toBe(presentAlreadyStopped())
  })
})
