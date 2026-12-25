import { describe, it, expect } from 'vitest'
import { jobKey } from '@learnn/session'
import { makeTestConfig, withChannels } from '@learnn/shared/test-utils'
import { createLogger } from '@learnn/shared'
import {
  presentStopConfirmed,
  presentResumeConfirmed,
  presentUnauthorizedCommand,
} from '@learnn/collaboration'
import { FakeGitHubBacklogApi } from '@learnn/connectors/test-utils'
import { InMemoryRunCapabilityStore } from '@learnn/execution/test-utils'
import type { RunCapabilityStore } from '@learnn/execution'
import { receiveEvent } from '@learnn/slack'
import { FakeSlackPublisher, makeMentionEvent } from '@learnn/slack/test-utils'
import { handleMention, type MentionPipelineDeps } from '@learnn/session'
import type { JobState } from '@learnn/session'
import { scriptCoordinator } from '@learnn/session/test-utils'
import { openTestDb, SqliteInputStore, SqliteRawEventStore } from '@learnn/storage-sqlite'

const keyFor = (threadTs: string) => jobKey({ teamId: 'T1', channelId: 'C_FOO_TAG', threadTs })

/**
 * Finding r0-1 (Critical): the stop/resume kill-switch must be reachable through
 * the REAL production `handleMention`, not a test-local `handle()`. These
 * witnesses drive the production pipeline: an allowlisted `stop`/`resume` must
 * route to session stop/resume → execution revoke → thread confirmation, and an
 * unauthorized command must be refused in the production path. RED at the base,
 * where `handleMention` sends `stop`/`resume` to triage and never wires dispatch.
 *
 * The thread command dispatch needs state the current deps do not carry yet: the
 * per-thread job store, the execution capability store, and the command
 * allowlist. The fix widens `MentionPipelineDeps` to carry them; the contract
 * fixes their shape here so the implementer wires to it.
 */

/** Per-thread job store the production pipeline reads/writes to apply stop/resume. */
interface JobStore {
  get(threadTs: string): JobState | null
  set(threadTs: string, job: JobState): void
}

/** Deps the wired pipeline requires; a superset of the base `MentionPipelineDeps`. */
interface StopResumeDeps extends MentionPipelineDeps {
  execution: RunCapabilityStore
  jobs: JobStore
  commandAllowlist: readonly string[]
}

class FakeJobStore implements JobStore {
  private readonly jobs = new Map<string, JobState>()
  seed(threadTs: string, job: JobState): void {
    this.jobs.set(threadTs, job)
  }
  get(threadTs: string): JobState | null {
    return this.jobs.get(threadTs) ?? null
  }
  set(threadTs: string, job: JobState): void {
    this.jobs.set(threadTs, job)
  }
}

const logger = createLogger('silent')
const ALLOWLIST = ['U_ALICE'] as const

function openJob(blocks: JobState['blocks'] = []): JobState {
  return { status: 'open', blocks, activeRunId: 'run-1', queuedInputs: ['q1'] }
}

function makeDeps(jobs: FakeJobStore): {
  deps: StopResumeDeps
  publisher: FakeSlackPublisher
  execution: InMemoryRunCapabilityStore
} {
  const publisher = new FakeSlackPublisher()
  const execution = new InMemoryRunCapabilityStore()
  execution.issue({ runId: 'run-1', jobId: 'job-1', generation: 1, token: 't', expiresAt: 0 }, [
    'github:write',
  ])
  const deps: StopResumeDeps = {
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
  }
  return { deps, publisher, execution }
}

describe('handleMention wires stop/resume into the production pipeline (finding r0-1)', () => {
  it('r0-1-w1: an allowlisted `stop` revokes the run, blocks the job, keeps queued inputs, confirms', async () => {
    const jobs = new FakeJobStore()
    jobs.seed(keyFor('111.1'), openJob())
    const { deps, publisher, execution } = makeDeps(jobs)

    await handleMention(deps, makeMentionEvent({ userId: 'U_ALICE', ts: '111.1', text: 'stop' }))

    expect(await execution.isCapabilityValid('run-1')).toBe(false)
    expect(execution.grantsFor('run-1')).toEqual([])
    expect(jobs.get(keyFor('111.1'))?.blocks).toContain('manual_stop')
    expect(jobs.get(keyFor('111.1'))?.queuedInputs).toEqual(['q1'])
    expect(publisher.replies.at(-1)?.text).toBe(presentStopConfirmed())
  })

  it('r0-1-w2: an allowlisted `resume` lifts manual_stop in the production pipeline and confirms', async () => {
    const jobs = new FakeJobStore()
    jobs.seed(keyFor('112.1'), openJob(['manual_stop']))
    const { deps, publisher } = makeDeps(jobs)

    await handleMention(deps, makeMentionEvent({ userId: 'U_ALICE', ts: '112.1', text: 'resume' }))

    expect(jobs.get(keyFor('112.1'))?.blocks).not.toContain('manual_stop')
    expect(publisher.replies.at(-1)?.text).toBe(presentResumeConfirmed())
  })

  it('r0-1-w3: an unauthorized `stop` is refused in the production path — no revoke, no state change', async () => {
    const jobs = new FakeJobStore()
    const job = openJob()
    jobs.seed(keyFor('113.1'), job)
    const { deps, publisher, execution } = makeDeps(jobs)

    await handleMention(deps, makeMentionEvent({ userId: 'U_MALLORY', ts: '113.1', text: 'stop' }))

    expect(await execution.isCapabilityValid('run-1')).toBe(true)
    expect(jobs.get(keyFor('113.1'))).toEqual(job)
    expect(publisher.replies.at(-1)?.text).toBe(presentUnauthorizedCommand())
  })
})

it('r8-12 deduplicates raw commands without recording them as conversation inputs', async () => {
  const { deps, publisher } = makeDeps(new FakeJobStore())
  const anthropic = scriptCoordinator({ verdict: { verdict: 'answerable', confidence: 'high' } })
  deps.anthropic = anthropic
  const rawEvents = new SqliteRawEventStore(openTestDb())
  const threadTs = '114.1'
  const deliver = (eventId: string, text: string, userId = 'U_DENIED') =>
    receiveEvent(
      { rawEvents, botUserId: 'U_BOT', process: event => handleMention(deps, event) },
      makeMentionEvent({
        eventId,
        userId,
        ts: `114.${eventId}`,
        threadTs,
        text: `<@U_BOT> ${text}`,
      }),
      async () => {},
    )

  await deliver('1', 'stop')
  await deliver('1', 'stop')
  await deliver('2', 'RESUME')
  expect(publisher.replies.map(r => r.text)).toEqual([
    presentUnauthorizedCommand(),
    presentUnauthorizedCommand(),
  ])
  await deliver('3', 'resume', 'U_ALICE')
  await deliver('4', 'tell me more', 'U_ALICE')
  expect(anthropic.prompts.at(-1)).toBe('tell me more')
  const history = await deps.inputs.readConversation({
    teamId: 'T1',
    channelId: 'C_FOO_TAG',
    threadTs,
    limit: 10,
  })
  expect(history.map(input => input.eventId)).toEqual(['4'])
})

it('r8-12 also excludes commands stored by earlier versions', async () => {
  const { deps } = makeDeps(new FakeJobStore())
  const anthropic = scriptCoordinator({ verdict: { verdict: 'answerable', confidence: 'high' } })
  deps.anthropic = anthropic
  const old = makeMentionEvent({ userId: 'U_DENIED', text: 'stop', ts: '115.1' })
  await deps.inputs.register({ ...old, threadTs: old.ts, authorId: old.userId, eventTs: old.ts })
  await handleMention(
    deps,
    makeMentionEvent({ eventId: 'later', text: 'help', ts: '115.2', threadTs: old.ts }),
  )
  expect(anthropic.prompts.at(-1)).toBe('help')
})
