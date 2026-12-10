import { describe, it, expect, beforeEach, vi } from 'vitest'
import { createLogger } from '@learnn/shared'
import { makeMentionEvent } from '@learnn/slack/test-utils'
import { presentStopConfirmed, type ProgressSink } from '@learnn/collaboration'
import { InMemoryFakeSandboxProvider } from '@learnn/execution/test-utils'
import type { RunCapability } from '@learnn/execution'
import { openSandboxConversation, type JobState, type MentionPipelineDeps } from '@learnn/session'
import type { SlackMessageEvent } from '@learnn/slack'

/**
 * Finding r0-1, composition class (rejection r0-1-composition). The deployed
 * service composition root `main()` must hand `handleMention` a `provider` whose
 * `stop(jobId)` reaches the sandbox, and the jobs/execution stores it composes
 * must be the instances a start producer (`openSandboxConversation`) registers
 * into — otherwise a fix confined to packages/session leaves stop inert.
 */

const h = vi.hoisted(() => ({
  calls: [] as unknown[],
  callThrough: false,
  replies: [] as string[],
  dispatchRef: { current: undefined as ((e: unknown) => Promise<void>) | undefined },
  realHandleMention: undefined as ((d: unknown, e: unknown) => Promise<void>) | undefined,
  config: {
    slack: {
      botToken: 'xoxb-test',
      appToken: 'xapp-test',
      signingSecret: 'secret-test',
      botUserId: 'U_BOT',
      botName: 'learnn-tag',
    },
    anthropic: { apiKey: 'sk-test', model: 'claude-test' },
    channel: { channelId: 'C_LEARNN_TAG', repo: 'learnn-com/learnn-tag' },
    github: { token: 'ghp-test' },
    dbPath: ':memory:',
    commandAllowlist: ['U_ALICE'],
  },
}))

vi.mock('@learnn/shared', async importOriginal => {
  const actual = await importOriginal<typeof import('@learnn/shared')>()
  return { ...actual, loadConfig: () => h.config as ReturnType<typeof actual.loadConfig> }
})

vi.mock('@learnn/session', async importOriginal => {
  const actual = await importOriginal<typeof import('@learnn/session')>()
  h.realHandleMention = actual.handleMention as never
  class StubAnthropicClient {
    async complete(): Promise<string> {
      return ''
    }
  }
  return {
    ...actual,
    RealAnthropicClient: StubAnthropicClient,
    handleMention: async (deps: unknown, event: unknown): Promise<void> => {
      h.calls.push(deps)
      if (h.callThrough && h.realHandleMention) await h.realHandleMention(deps, event)
    },
  }
})

vi.mock('@learnn/slack', async importOriginal => {
  const actual = await importOriginal<typeof import('@learnn/slack')>()
  return {
    ...actual,
    createSlackApp: (deps: { process: (e: unknown) => Promise<void> }) => {
      h.dispatchRef.current = deps.process
      const publisher = {
        publishInThread: async (r: { text: string }): Promise<void> => {
          h.replies.push(r.text)
        },
      }
      return { app: { start: async () => undefined }, publisher }
    },
  }
})

interface ComposedDeps extends MentionPipelineDeps {
  provider?: { stop?: (jobId: string) => Promise<void> }
  execution?: MentionPipelineDeps['execution'] & {
    issue?: (c: RunCapability, g?: readonly string[]) => void
  }
}

class NullSink implements ProgressSink {
  async open(): Promise<string> {
    return 'ts'
  }
  async update(): Promise<void> {}
}

async function boot(): Promise<{
  dispatch: (e: SlackMessageEvent) => Promise<void>
  deps: ComposedDeps
}> {
  const { main } = await import('../main.js')
  await main()
  const dispatch = h.dispatchRef.current as (e: SlackMessageEvent) => Promise<void>
  await dispatch(makeMentionEvent({ eventId: 'Ev-cap', ts: 'cap.1', text: '<@U_BOT> hello' }))
  return { dispatch, deps: h.calls.at(-1) as ComposedDeps }
}

type Wired = Required<Pick<ComposedDeps, 'jobs' | 'execution' | 'provider'>> & {
  provider: { stop: (jobId: string) => Promise<void> }
  execution: { issue: (c: RunCapability, g?: readonly string[]) => void }
}

function wired(deps: ComposedDeps): Wired {
  expect(typeof deps.provider?.stop, 'main() must compose a provider').toBe('function')
  expect(typeof deps.execution?.issue, 'composed execution must accept issue').toBe('function')
  return deps as Wired
}

async function startInto(
  jobs: Wired['jobs'],
  execution: Wired['execution'],
  threadTs: string,
): Promise<{ jobId: string; runId: string }> {
  const producer = {
    provider: new InMemoryFakeSandboxProvider(),
    progress: new NullSink(),
    logger: createLogger('silent'),
    jobs,
    execution,
  }
  const outcome = await openSandboxConversation(
    producer as never,
    { channelId: 'C_LEARNN_TAG', repo: 'learnn-com/learnn-tag', prompt: 'go' },
    { channelId: 'C_LEARNN_TAG', threadTs },
  )
  if (!outcome.ok) throw new Error('expected an open conversation')
  const job: JobState | null = jobs.get(threadTs)
  expect(job?.status).toBe('open')
  return { jobId: outcome.conversation.jobId, runId: job?.activeRunId ?? '' }
}

describe("main() composition of the stop path's provider and shared stores (r0-1)", () => {
  beforeEach(() => {
    h.calls.length = 0
    h.replies.length = 0
    h.callThrough = false
  })

  it('r0-1-composition: main() hands handleMention a provider carrying stop(jobId)', async () => {
    const { deps } = await boot()
    expect(typeof deps.provider?.stop).toBe('function')
  })

  it("r0-1-composition-shared: a job started into main()'s composed stores is stopped through main()'s dispatch via provider.stop", async () => {
    const { dispatch, deps } = await boot()
    const { jobs, execution, provider } = wired(deps)
    const stopSpy = vi.spyOn(provider, 'stop').mockResolvedValue(undefined)
    const { jobId, runId } = await startInto(jobs, execution, '700.1')

    h.callThrough = true
    await dispatch(
      makeMentionEvent({ userId: 'U_ALICE', eventId: 'Ev-s', ts: '700.1', text: '<@U_BOT> stop' }),
    )

    expect(stopSpy).toHaveBeenCalledWith(jobId)
    expect(await execution.isCapabilityValid(runId)).toBe(false)
    expect(jobs.get('700.1')?.blocks).toContain('manual_stop')
    expect(h.replies.at(-1)).toBe(presentStopConfirmed())
  })
})
