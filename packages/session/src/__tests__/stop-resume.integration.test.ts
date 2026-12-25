import { jobKey } from '../job-key.js'
import { describe, it, expect, onTestFinished } from 'vitest'
import { createLogger } from '@learnn/shared'
import {
  makeTestConfig,
  FakeConversationPublisher,
  makeChannelMessage,
  withChannels,
} from '@learnn/shared/test-utils'
import { openTestDb, SqliteInputStore } from '@learnn/storage-sqlite'
import {
  presentStopConfirmed,
  presentResumeConfirmed,
  presentResumeStillBlocked,
  presentNothingToResume,
  presentUnauthorizedCommand,
} from '@learnn/collaboration'
import { FakeGitHubBacklogApi } from '@learnn/connectors/test-utils'
import { InMemoryRunCapabilityStore } from '@learnn/execution/test-utils'
import { handleMention, type MentionPipelineDeps } from '../pipeline.js'
import type { JobState } from '../stop-resume.js'
import { FakeAnthropicClient } from '../test-utils/index.js'

const threadTs = '123.1'

function openJob(blocks: JobState['blocks'] = []): JobState {
  return { status: 'open', blocks, activeRunId: 'run-1', queuedInputs: ['q1'] }
}

function setup(blocks: JobState['blocks'] = []) {
  const db = openTestDb()
  onTestFinished(() => {
    db.close()
  })
  const key = jobKey({ teamId: 'T1', channelId: 'C_FOO_TAG', threadTs })
  const jobs = new Map([[key, openJob(blocks)]])
  const publisher = new FakeConversationPublisher()
  const execution = new InMemoryRunCapabilityStore()
  execution.issue({ runId: 'run-1', jobId: 'job-1', generation: 1, token: 't', expiresAt: 0 }, [
    'github:write',
  ])
  const deps: MentionPipelineDeps = {
    ...withChannels(makeTestConfig()),
    allowlist: { isAllowed: () => true },
    inputs: new SqliteInputStore(db),
    logger: createLogger('silent'),
    anthropic: new FakeAnthropicClient(),
    backlog: new FakeGitHubBacklogApi({ issues: [] }),
    publisher,
    execution,
    jobs: {
      get: ts => jobs.get(ts) ?? null,
      set: (ts, job) => jobs.set(ts, job),
    },
    commandAllowlist: ['U_ALICE'],
  }
  let seq = 0
  async function send(command: string, userId = 'U_ALICE') {
    const event = makeChannelMessage({
      eventId: `Ev-${++seq}`,
      threadTs,
      userId,
      text: `${command}`,
    })
    await handleMention(deps, event)
    return { job: jobs.get(key), reply: publisher.replies.at(-1) }
  }
  return { send, execution }
}

describe('stop/resume full flow with fakes (T-5)', () => {
  it('AC1: stop revokes the run, blocks the job, keeps queued inputs, confirms in thread', async () => {
    const { send, execution } = setup()
    const { reply, job } = await send('stop')
    expect(await execution.isCapabilityValid('run-1')).toBe(false)
    expect(execution.grantsFor('run-1')).toEqual([])
    expect(job?.blocks).toContain('manual_stop')
    expect(job?.queuedInputs).toEqual(['q1'])
    expect(reply).toMatchObject({ threadTs, text: presentStopConfirmed() })
  })

  it('AC2: resume after stop lifts manual_stop and confirms', async () => {
    const { send } = setup()
    const stopped = await send('stop')
    expect(stopped.job?.blocks).toContain('manual_stop')
    const { reply, job } = await send('resume')
    expect(job?.blocks).toEqual([])
    expect(reply).toMatchObject({ threadTs, text: presentResumeConfirmed() })
  })

  it('AC4: resume with a budget block clears only manual_stop; job stays blocked', async () => {
    const { send } = setup(['manual_stop', 'budget'])
    const { reply, job } = await send('resume')
    expect(job?.blocks).toEqual(['budget'])
    expect(reply).toMatchObject({ threadTs, text: presentResumeStillBlocked() })
  })

  it('AC5: resume with no manual_stop is a no-op naming nothing to resume', async () => {
    const { send } = setup(['budget'])
    const { job, reply } = await send('resume')
    expect(job?.blocks).toEqual(['budget'])
    expect(reply).toMatchObject({ threadTs, text: presentNothingToResume() })
  })

  it('AC6: an unauthorized stop is refused with no revoke and no state change', async () => {
    const { send, execution } = setup()
    const { reply, job } = await send('stop', 'U_MALLORY')
    expect(reply).toMatchObject({ threadTs, text: presentUnauthorizedCommand() })
    expect(job).toEqual(openJob())
    expect(await execution.isCapabilityValid('run-1')).toBe(true)
  })
})
