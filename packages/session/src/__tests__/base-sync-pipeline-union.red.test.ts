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
  presentStopConfirmed,
  presentResumeConfirmed,
  presentUnauthorizedCommand,
} from '@learnn/collaboration'
import { FakeGitHubBacklogApi } from '@learnn/connectors/test-utils'
import { InMemoryRunCapabilityStore } from '@learnn/execution/test-utils'
import { FakeSkillExecutor } from '../test-utils/fake-skill-executor.js'
import { FakeAnthropicClient } from '../test-utils/index.js'
import { handleMention, type MentionPipelineDeps } from '../pipeline.js'
import type { JobState } from '../stop-resume.js'

const keyFor = (threadTs: string) => jobKey({ teamId: 'T1', channelId: 'C_FOO_TAG', threadTs })

// r7-8: handleMention must be the UNION of origin/main (#17 note gate, #22 status/skills
// commands, markProcessed) and the story stop/resume dispatch — all with the stop deps wired.
function unionDeps(): {
  deps: MentionPipelineDeps
  publisher: FakeConversationPublisher
  anthropic: FakeAnthropicClient
  jobs: Map<string, JobState>
  execution: InMemoryRunCapabilityStore
} {
  const publisher = new FakeConversationPublisher()
  const anthropic = new FakeAnthropicClient({ reply: 'model answer' })
  const jobs = new Map<string, JobState>()
  const execution = new InMemoryRunCapabilityStore()
  execution.issue({ runId: 'run-1', jobId: 'job-1', generation: 1, token: 't', expiresAt: 0 }, [
    'github:write',
  ])
  const deps: MentionPipelineDeps = {
    ...withChannels(makeTestConfig()),
    allowlist: { isAllowed: () => true },
    inputs: new SqliteInputStore(openTestDb()),
    anthropic,
    publisher,
    backlog: new FakeGitHubBacklogApi({ issues: [] }),
    logger: createLogger('silent'),
    execution,
    jobs: { get: t => jobs.get(t) ?? null, set: (t, j) => void jobs.set(t, j) },
    commandAllowlist: ['U_ALICE'],
  }
  return { deps, publisher, anthropic, jobs, execution }
}

const wire = (deps: MentionPipelineDeps): void => {
  deps.commands = { skills: { runnable: [], errors: [] }, executor: new FakeSkillExecutor() }
}

describe('pipeline union of main #17/#22 and story stop/resume (r7-8)', () => {
  it('r7-8-w1: a note " // between us" is ignored: no reply, no model call', async () => {
    const { deps, publisher, anthropic } = unionDeps()
    await handleMention(deps, makeChannelMessage({ ts: '700.1', text: '// between us' }))
    expect(publisher.replies).toEqual([])
    expect(anthropic.prompts).toEqual([])
  })

  it('r7-8-w1: an allowlisted note " // stop" never stops the run: capability valid, no reply, no model call', async () => {
    const { deps, publisher, anthropic, jobs, execution } = unionDeps()
    jobs.set(keyFor('700.2'), {
      status: 'open',
      blocks: [],
      activeRunId: 'run-1',
      queuedInputs: [],
    })
    await handleMention(
      deps,
      makeChannelMessage({ userId: 'U_ALICE', ts: '700.2', text: '// stop' }),
    )
    expect(await execution.isCapabilityValid('run-1')).toBe(true)
    expect(jobs.get(keyFor('700.2'))?.blocks).toEqual([])
    expect(publisher.replies).toEqual([])
    expect(anthropic.prompts).toEqual([])
  })

  it('r7-8-w2: bare status (commands unwired) is answered deterministically, no model', async () => {
    const { deps, publisher, anthropic } = unionDeps()
    await handleMention(deps, makeChannelMessage({ ts: '701.1', text: 'status' }))
    expect(publisher.replies).toHaveLength(1)
    expect(publisher.replies[0]?.text).toContain('Pending inputs: 0')
    expect(anthropic.prompts).toEqual([])
  })

  it('r7-8-w3: an answered mention is not pending when status follows in its thread', async () => {
    const { deps, publisher } = unionDeps()
    await handleMention(
      deps,
      makeChannelMessage({ eventId: 'E1', ts: '702.1', threadTs: '702.1', text: 'hi' }),
    )
    await handleMention(
      deps,
      makeChannelMessage({
        eventId: 'E2',
        ts: '702.2',
        threadTs: '702.1',
        text: 'status',
      }),
    )
    expect(publisher.replies.at(-1)?.text).toContain('Pending inputs: 0')
  })

  it('r7-8-w4: bare skills (commands unwired) is answered once, no model', async () => {
    const { deps, publisher, anthropic } = unionDeps()
    await handleMention(deps, makeChannelMessage({ ts: '703.1', text: 'skills' }))
    expect(publisher.replies).toHaveLength(1)
    expect(publisher.replies[0]?.text).toMatch(/Runnable skills:|No runnable skills/)
    expect(anthropic.prompts).toEqual([])
  })

  it('r7-8-w5: unwired `run deploy: x` gets one notice, model never asked', async () => {
    const { deps, publisher, anthropic } = unionDeps()
    await handleMention(deps, makeChannelMessage({ ts: '704.1', text: 'run deploy: x' }))
    expect(publisher.replies).toHaveLength(1)
    expect(anthropic.prompts).toEqual([])
  })

  it('r7-8-w6: commands wired next to the stop deps, skills lists none-available', async () => {
    const { deps, publisher } = unionDeps()
    wire(deps)
    await handleMention(deps, makeChannelMessage({ ts: '705.1', text: 'skills' }))
    expect(publisher.replies).toHaveLength(1)
    expect(publisher.replies[0]?.text).toContain('No runnable skills')
  })

  it('r7-8-c1: allowlisted stop with commands wired still revokes and confirms (stop before routeCommand)', async () => {
    const { deps, publisher, jobs, execution } = unionDeps()
    wire(deps)
    jobs.set(keyFor('706.1'), {
      status: 'open',
      blocks: [],
      activeRunId: 'run-1',
      queuedInputs: [],
    })
    await handleMention(deps, makeChannelMessage({ userId: 'U_ALICE', ts: '706.1', text: 'stop' }))
    expect(await execution.isCapabilityValid('run-1')).toBe(false)
    expect(publisher.replies.at(-1)?.text).toBe(presentStopConfirmed())
  })

  it('r7-8-c1: allowlisted resume with commands wired lifts manual_stop (resume before routeCommand)', async () => {
    const { deps, publisher, jobs } = unionDeps()
    wire(deps)
    jobs.set(keyFor('707.1'), {
      status: 'open',
      blocks: ['manual_stop'],
      activeRunId: null,
      queuedInputs: [],
    })
    await handleMention(
      deps,
      makeChannelMessage({ userId: 'U_ALICE', ts: '707.1', text: 'resume' }),
    )
    expect(jobs.get(keyFor('707.1'))?.blocks).not.toContain('manual_stop')
    expect(publisher.replies.at(-1)?.text).toBe(presentResumeConfirmed())
  })

  it('r7-8-c1: non-allowlisted stop/resume with commands wired is refused, no state change', async () => {
    const { deps, publisher, jobs, execution } = unionDeps()
    wire(deps)
    const job: JobState = { status: 'open', blocks: [], activeRunId: 'run-1', queuedInputs: [] }
    jobs.set(keyFor('708.1'), job)
    for (const [i, word] of ['stop', 'resume'].entries()) {
      await handleMention(
        deps,
        makeChannelMessage({
          eventId: `EU${i}`,
          userId: 'U_MALLORY',
          ts: `708.${i + 1}`,
          threadTs: '708.1',
          text: `${word}`,
        }),
      )
      expect(publisher.replies.at(-1)?.text).toBe(presentUnauthorizedCommand())
    }
    expect(publisher.replies).toHaveLength(2)
    expect(await execution.isCapabilityValid('run-1')).toBe(true)
    expect(jobs.get(keyFor('708.1'))).toEqual(job)
  })

  it('r7-8-w9: bare status with commands wired is answered once with Pending inputs, no model', async () => {
    const { deps, publisher, anthropic } = unionDeps()
    wire(deps)
    await handleMention(deps, makeChannelMessage({ ts: '709.1', text: 'status' }))
    expect(publisher.replies).toHaveLength(1)
    expect(publisher.replies[0]?.text).toContain('Pending inputs')
    expect(anthropic.prompts).toEqual([])
  })

  it.each([
    ['r7-8-w7', 'stop', { status: 'open', blocks: [], activeRunId: 'run-1', queuedInputs: [] }],
    [
      'r7-8-w8',
      'resume',
      { status: 'open', blocks: ['manual_stop'], activeRunId: null, queuedInputs: [] },
    ],
  ] as [string, string, JobState][])(
    '%s: after an allowlisted %s mention, status in the thread shows Pending inputs: 0 (markProcessed on dispatch path)',
    async (_id, word, job) => {
      const { deps, publisher } = unionDeps()
      deps.jobs?.set('710.1', job)
      await handleMention(
        deps,
        makeChannelMessage({
          eventId: 'EC1',
          userId: 'U_ALICE',
          ts: '710.1',
          text: `${word}`,
        }),
      )
      await handleMention(
        deps,
        makeChannelMessage({
          eventId: 'EC2',
          userId: 'U_ALICE',
          ts: '710.2',
          threadTs: '710.1',
          text: 'status',
        }),
      )
      expect(publisher.replies).toHaveLength(2)
      expect(publisher.replies.at(-1)?.text).toContain('Pending inputs: 0')
    },
  )
})
