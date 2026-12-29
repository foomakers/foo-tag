import { describe, it, expect, vi } from 'vitest'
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
  presentAlreadyClosed,
  presentCloseNeedsStop,
  presentNotClosed,
  presentReopened,
  presentUnauthorizedCommand,
  type ProgressSink,
} from '@learnn/collaboration'
import { FakeGitHubBacklogApi } from '@learnn/connectors/test-utils'
import {
  InMemoryFakeSandboxProvider,
  InMemoryRunCapabilityStore,
} from '@learnn/execution/test-utils'
import type { StartJobRequest } from '@learnn/execution'
import {
  handleMention,
  type JobStore,
  type LifecycleDeps,
  type MentionPipelineDeps,
} from '../pipeline.js'
import type { SaveResult } from '../lifecycle.js'
import type { JobState } from '../stop-resume.js'
import { scriptCoordinator } from '../test-utils/index.js'

const keyFor = (threadTs: string) => jobKey({ teamId: 'T1', channelId: 'C_FOO_TAG', threadTs })

class NullSink implements ProgressSink {
  async open(): Promise<string> {
    return 'ts'
  }
  async update(): Promise<void> {}
}

class Provider extends InMemoryFakeSandboxProvider {
  readonly log: string[] = []
  override async startJob(request: StartJobRequest) {
    this.log.push(`start:${request.prompt}`)
    const started = await super.startJob(request)
    if (request.prompt !== 'old') setTimeout(() => void this.complete(started.jobId), 0)
    return started
  }
  override async stop(jobId: string) {
    this.log.push('provider-stop')
    return super.stop(jobId)
  }
}

class Jobs implements JobStore {
  readonly map = new Map<string, JobState>()
  get(t: string) {
    return this.map.get(t) ?? null
  }
  set(t: string, j: JobState) {
    this.map.set(t, j)
  }
}

const job = (o: Partial<JobState> = {}): JobState => ({
  status: 'done',
  blocks: [],
  activeRunId: null,
  queuedInputs: [],
  jobId: 'job-1',
  ...o,
})

function setup(
  save: () => Promise<SaveResult> = async () => ({ verified: true }),
  opts: { sandbox?: boolean } = {},
) {
  const provider = new Provider()
  const jobs = new Jobs()
  const publisher = new FakeConversationPublisher()
  const execution = new InMemoryRunCapabilityStore()
  const anthropic = scriptCoordinator({ verdict: { verdict: 'answerable', confidence: 'high' } })
  const log = provider.log
  const confirms: unknown[] = []
  const lifecycle: LifecycleDeps = {
    save: async () => {
      log.push('save')
      return save()
    },
    confirmClose: async input => void confirms.push(input),
  }
  const deps: MentionPipelineDeps = {
    ...withChannels(makeTestConfig()),
    allowlist: { isAllowed: () => true },
    inputs: new SqliteInputStore(openTestDb()),
    anthropic,
    publisher,
    backlog: new FakeGitHubBacklogApi({ issues: [] }),
    logger: createLogger('silent'),
    execution,
    jobs,
    commandAllowlist: ['U_ALICE'],
    provider,
    lifecycle,
    sandbox: {
      provider,
      progress: new NullSink(),
      logger: createLogger('silent'),
      jobs,
      execution,
    },
  }
  if (opts.sandbox === false) delete deps.sandbox
  let seq = 0
  const say = (text: string, ts: string, userId = 'U_ALICE') =>
    handleMention(deps, makeChannelMessage({ userId, ts, eventId: `El-${++seq}`, text: `${text}` }))
  return { provider, jobs, publisher, anthropic, confirms, log, say, execution, deps }
}

const last = (p: FakeConversationPublisher) => p.replies.at(-1)?.text

describe('lifecycle commands through handleMention', () => {
  it('redo: stop, then verified save, then a new run with the text; triage is bypassed', async () => {
    const t = setup()
    const started = await t.provider.startJob({ channelId: 'c', repo: 'r', prompt: 'old' })
    t.log.length = 0
    t.jobs.set(keyFor('1.1'), job({ status: 'open', activeRunId: 'run-1', jobId: started.jobId }))
    t.provider.log.length = 0
    await t.say('redo: try again', '1.1')
    expect(t.log).toEqual(['provider-stop', 'save', 'start:try again'])
    expect(t.anthropic.prompts).toEqual([])
    expect(t.jobs.get(keyFor('1.1'))?.blocks).toEqual([])
    expect(t.publisher.replies.map(r => r.text).join('\n')).toMatch(/Stopped and saved/)
  })

  it('redo after reopen keeps the generation on the job and the capability (F8)', async () => {
    const t = setup()
    const issued: number[] = []
    const issue = t.execution.issue.bind(t.execution)
    t.execution.issue = (c, g) => (issued.push(c.generation), issue(c, g))
    t.jobs.set(keyFor('10.1'), job({ generation: 3 }))
    await t.say('redo: x', '10.1')
    await vi.waitFor(() => expect(issued.length).toBe(1))
    expect(t.jobs.get(keyFor('10.1'))?.generation).toBe(3)
    expect(issued).toEqual([3])
  })

  it('redo with empty text starts with no input', async () => {
    const t = setup()
    t.jobs.set(keyFor('2.1'), job())
    await t.say('redo:', '2.1')
    expect(t.log).toEqual(['save', 'start:'])
  })

  it('redo without sandbox deps neither stops nor says a run starts (F3)', async () => {
    const t = setup(undefined, { sandbox: false })
    t.jobs.set(keyFor('8.1'), job())
    await t.say('redo: x', '8.1')
    expect(t.log).toEqual([])
    expect(last(t.publisher)).not.toMatch(/Starting a new run/)
  })

  it('redo does not leave the job marked as starting (F2)', async () => {
    const t = setup()
    t.jobs.set(keyFor('9.1'), job())
    await t.say('redo: x', '9.1')
    expect(t.jobs.get(keyFor('9.1'))?.runPending).toBeFalsy()
  })

  it('redo does not start when the save is unverified, and says so', async () => {
    const t = setup(async () => ({ verified: false, reason: 'checkpoint_failed' }))
    t.jobs.set(keyFor('3.1'), job())
    await t.say('redo: x', '3.1')
    expect(t.log).toEqual(['save'])
    expect(last(t.publisher)).toMatch(/checkpoint_failed/)
  })

  it('close raises a confirmation and archives nothing', async () => {
    const t = setup()
    t.jobs.set(keyFor('4.1'), job())
    await t.say('close', '4.1')
    expect(t.confirms).toEqual([
      {
        teamId: 'T1',
        channelId: 'C_FOO_TAG',
        threadTs: '4.1',
        jobId: 'job-1',
        requesterId: 'U_ALICE',
      },
    ])
    expect(t.jobs.get(keyFor('4.1'))?.status).toBe('done')
    expect(t.log).toEqual([])
  })

  it('close notices: already closed, active run', async () => {
    const t = setup()
    t.jobs.set(keyFor('5.1'), job({ status: 'closed' }))
    await t.say('close', '5.1')
    expect(last(t.publisher)).toBe(presentAlreadyClosed())
    t.jobs.set(keyFor('5.2'), job({ status: 'open', activeRunId: 'r' }))
    await t.say('close', '5.2')
    expect(last(t.publisher)).toBe(presentCloseNeedsStop())
    expect(t.confirms).toEqual([])
  })

  it('reopen advances the generation; on a non-closed job it is a no-op notice', async () => {
    const t = setup()
    t.jobs.set(keyFor('6.1'), job({ status: 'closed', generation: 1 }))
    await t.say('reopen', '6.1')
    expect(last(t.publisher)).toBe(presentReopened(2))
    expect(t.jobs.get(keyFor('6.1'))).toMatchObject({ status: 'done', generation: 2 })
    await t.say('reopen', '6.1')
    expect(last(t.publisher)).toBe(presentNotClosed())
    expect(t.jobs.get(keyFor('6.1'))?.generation).toBe(2)
  })

  it('unauthorized users trigger no lifecycle action', async () => {
    const t = setup()
    const closed = job({ status: 'closed' })
    t.jobs.set(keyFor('7.1'), closed)
    t.jobs.set(keyFor('7.2'), job())
    for (const [text, ts] of [
      ['reopen', '7.1'],
      ['redo: x', '7.2'],
      ['close', '7.2'],
    ] as const) {
      await t.say(text, ts, 'U_MALLORY')
      expect(last(t.publisher)).toBe(presentUnauthorizedCommand())
    }
    expect(t.jobs.get(keyFor('7.1'))).toEqual(closed)
    expect(t.log).toEqual([])
    expect(t.confirms).toEqual([])
  })

  it('unaddressed thread replies from unauthorized users are dropped silently (F1)', async () => {
    const t = setup()
    t.jobs.set(keyFor('9.1'), job())
    await handleMention(
      t.deps,
      makeChannelMessage({
        userId: 'U_MALLORY',
        ts: '9.1',
        eventId: 'E-9',
        text: 'close',
        addressed: false,
      }),
    )
    expect(t.publisher.replies).toEqual([])
  })
})
