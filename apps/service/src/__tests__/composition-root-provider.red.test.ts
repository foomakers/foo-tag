import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import {
  presentInputQueued,
  presentStopConfirmed,
  presentUnauthorizedCommand,
} from '@learnn/collaboration'
import { FakeManagedAgentsSdk } from '@learnn/execution/test-utils'
import { ManagedAgentsSessionError, type RunCapability } from '@learnn/execution'
import { type MentionPipelineDeps } from '@learnn/session'
import { type ChannelMessage } from '@learnn/shared'
import { makeChannelMessage } from '@learnn/shared/test-utils'

const keyFor = (threadTs: string) => JSON.stringify(['T1', 'C_FOO_TAG', threadTs])

/**
 * Finding r0-1, composition class (rejection r0-1-composition). The deployed
 * service composition root `main()` must hand `handleMention` a `provider` whose
 * `stop(jobId)` reaches the sandbox, and the jobs/execution stores it composes
 * must be the instances a start producer (`openSandboxConversation`) registers
 * into — otherwise a fix confined to packages/session leaves stop inert.
 */

const h = vi.hoisted(() => ({
  calls: [] as unknown[],
  sdk: undefined as FakeManagedAgentsSdk | undefined,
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
      botName: 'foo-tag',
    },
    channel: { botUserId: 'U_BOT', botName: 'foo-tag' },
    anthropic: { apiKey: 'sk-test', model: 'claude-test' },
    channels: [
      {
        channelId: 'C_FOO_TAG',
        repo: 'foomakers/foo-tag',
        allowlist: ['U_ALICE', 'U_MALLORY', 'U_HUMAN'],
        admins: [],
      },
    ],
    github: { token: 'ghp-test' },
    dbPath: ':memory:',
    commandAllowlist: ['U_ALICE'],
    admission: { minDiskBytes: 0, minMemoryBytes: 0 },
  },
}))

const manifest = `---
name: refine
description: Refine a story
connectors: [github]
levels: [read]
---
`

vi.mock('@learnn/execution', async importOriginal => {
  const actual = await importOriginal<typeof import('@learnn/execution')>()
  return {
    ...actual,
    AnthropicManagedAgentsSdk: class extends FakeManagedAgentsSdk {
      constructor() {
        super()
        h.sdk = this
      }
    },
    nodeGitRunner: async ([operation]: string[]) => {
      const stdout = {
        remote: 'git@github.com:foomakers/foo-tag.git',
        'rev-parse': 'a'.repeat(40),
        'ls-tree': `100644 blob ${'b'.repeat(40)}\t.agents/skills/refine/SKILL.md\0`,
        'cat-file': manifest,
      }[operation]
      return { stdout: stdout ?? '', stderr: '', exitCode: stdout === undefined ? 1 : 0 }
    },
  }
})

vi.mock('@learnn/connectors', async importOriginal => ({
  ...(await importOriginal<typeof import('@learnn/connectors')>()),
  RestGitHubReadApi: class {
    async getRemoteHead() {
      return { ok: true, value: 'a'.repeat(40) }
    }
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
          // Every run of this channel first announces its default repository (#161).
          if (!r.text.includes('default repository')) h.replies.push(r.text)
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

async function boot(): Promise<{
  dispatch: (e: ChannelMessage) => Promise<void>
  deps: ComposedDeps
}> {
  const { main } = await import('../main.js')
  await main()
  const dispatch = h.dispatchRef.current as (e: ChannelMessage) => Promise<void>
  await dispatch(makeChannelMessage({ eventId: 'Ev-cap', ts: 'cap.1', text: 'hello' }))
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

// Slack ts is unique per message: edits and deliveries are keyed by it.
const stamps = new Map<string, string>()
const stamp = (eventId: string) => {
  if (!stamps.has(eventId)) stamps.set(eventId, `700.${2 + stamps.size}`)
  return stamps.get(eventId)!
}

const say = (text: string, eventId: string) =>
  makeChannelMessage({
    userId: 'U_ALICE',
    eventId,
    threadTs: '700.1',
    ts: stamp(eventId),
    text: `${text}`,
  })

describe("main() composition of the stop path's provider and shared stores (r0-1)", () => {
  beforeEach(() => {
    vi.stubEnv('SANDBOX_PROVIDER', 'managed-agents')
    vi.stubEnv('ANTHROPIC_AGENT_ID', 'agent')
    vi.stubEnv('ANTHROPIC_ENVIRONMENT_ID', 'env')
    vi.stubEnv('SANDBOX_CHANNEL_PROVIDERS', undefined)
    h.sdk = undefined
    h.calls.length = 0
    h.replies.length = 0
    h.callThrough = false
  })

  afterEach(() => vi.unstubAllEnvs())

  it.each([
    ['docker-pi', undefined],
    ['managed-agents', '{"C_FOO_TAG":"docker-pi"}'],
    ['managed-agents', 'invalid'],
    [undefined, undefined],
  ])('r9-18 refuses cloud execution for %s with overrides %s', async (provider, overrides) => {
    vi.stubEnv('SANDBOX_PROVIDER', provider)
    vi.stubEnv('SANDBOX_CHANNEL_PROVIDERS', overrides)
    const { dispatch, deps } = await boot()
    h.callThrough = true
    const run = dispatch(say('run refine: 28', 'Ev-provider'))
    await new Promise(resolve => setImmediate(resolve))
    const jobId = deps.jobs?.get('700.1')?.jobId
    if (jobId) h.sdk?.completeSession(jobId)
    await run
    expect(h.sdk?.opened ?? []).toHaveLength(0)
    expect(jobId).toBeUndefined()
    expect(h.replies).toHaveLength(1)
  })

  it('r9-18 honors a managed channel override on a Docker host', async () => {
    vi.stubEnv('SANDBOX_PROVIDER', 'docker-pi')
    vi.stubEnv('SANDBOX_CHANNEL_PROVIDERS', '{"C_FOO_TAG":"managed-agents"}')
    const { deps } = await boot()
    expect(deps.commands?.executor).toBeDefined()
    expect(h.sdk).toBeDefined()
  })

  it('r0-1-composition: main() hands handleMention a provider carrying stop(jobId)', async () => {
    const { deps } = await boot()
    expect(typeof deps.provider?.stop).toBe('function')
  })

  it('r0-1 stops the actual skill session and revokes its declared grants', async () => {
    const { dispatch, deps } = await boot()
    const { jobs, execution } = wired(deps)
    const issue = vi.spyOn(execution, 'issue')
    const revoke = vi.spyOn(execution, 'revokeGrants')
    h.callThrough = true
    const running = dispatch(say('run refine: story 28', 'Ev-run'))
    await vi.waitFor(() => expect(jobs.get(keyFor('700.1'))?.activeRunId).toBeTruthy())
    const runId = jobs.get(keyFor('700.1'))!.activeRunId!
    const jobId = jobs.get(keyFor('700.1'))!.jobId!
    expect(await execution.isCapabilityValid(runId)).toBe(true)
    expect(issue).toHaveBeenCalledWith(expect.objectContaining({ runId, jobId }), ['github:read'])
    expect(h.sdk?.opened[0]?.agent.skills).toContain('refine')

    await dispatch(say('stop', 'Ev-stop'))
    await running
    expect(revoke).toHaveBeenCalledWith(runId)
    expect(await execution.isCapabilityValid(runId)).toBe(false)
    expect(jobs.get(keyFor('700.1'))?.blocks).toContain('manual_stop')
    expect(h.replies.at(-1)).toBe(presentStopConfirmed())
    await expect(h.sdk!.sendEvent(jobId, 'late')).rejects.toThrow('closed')
  })

  it('r9-17 refuses an unlisted sender before recording or dispatching a skill', async () => {
    const { dispatch, deps } = await boot()
    const register = vi.spyOn(deps.inputs, 'register')
    const run = vi.spyOn(deps.commands!.executor, 'run').mockResolvedValue({
      status: 'completed',
      output: 'ran',
    })
    h.callThrough = true
    await dispatch({ ...say('RUN refine: <@U_ALICE>', 'Ev-denied'), userId: 'U_MALLORY' })
    expect(register).not.toHaveBeenCalled()
    expect(run).not.toHaveBeenCalled()
    expect(h.replies).toEqual([presentUnauthorizedCommand()])
  })

  it('r9-23 queues authorized follow-ups once and delivers FIFO before the next skill input', async () => {
    const { dispatch, deps } = await boot()
    const { jobs } = wired(deps)
    const send = vi.spyOn(h.sdk!, 'sendEvent')
    const triage = vi.spyOn(deps.anthropic, 'complete')
    h.callThrough = true
    const first = dispatch(say('run refine: first', 'Ev-first'))
    await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(1))
    const old = jobs.get(keyFor('700.1'))!.jobId!
    await dispatch(say('one', 'Ev-one'))
    await dispatch(say('one', 'Ev-one'))
    await dispatch({ ...say('denied', 'Ev-denied'), userId: 'U_MALLORY' })
    await dispatch(say('two', 'Ev-two'))
    await dispatch(say('stop', 'Ev-stop'))
    await first
    await dispatch(say('resume', 'Ev-resume'))
    expect(send.mock.calls).toEqual([[old, 'first']])
    const second = dispatch(say('run refine: next', 'Ev-next'))
    await vi.waitFor(() => expect(jobs.get(keyFor('700.1'))?.activeRunId).toBeTruthy())
    const fresh = jobs.get(keyFor('700.1'))!.jobId!
    h.sdk!.completeSession(fresh)
    await second

    expect(fresh).not.toBe(old)
    expect(send.mock.calls.slice(1)).toEqual([
      [fresh, 'one'],
      [fresh, 'two'],
      [fresh, 'next'],
    ])
    expect(triage).not.toHaveBeenCalled()
    expect(h.replies.filter(text => text === presentInputQueued())).toHaveLength(1)
    expect(h.replies).toContain(presentUnauthorizedCommand())
  })

  it.each([false, true])(
    'r9-23 keeps idle and reopening follow-ups in order with prior input %s',
    async queued => {
      const { dispatch, deps } = await boot()
      const { jobs } = wired(deps)
      const sdk = h.sdk!
      h.callThrough = true
      const first = dispatch(say('run refine: first', 'Ev-first'))
      await vi.waitFor(() => expect(jobs.get(keyFor('700.1'))?.activeRunId).toBeTruthy())
      if (queued) await dispatch(say('queued', 'Ev-queued'))
      await dispatch(say('stop', 'Ev-stop'))
      await first
      await dispatch(say('resume', 'Ev-resume'))
      h.replies.length = 0

      await dispatch(say('idle', 'Ev-idle'))
      await dispatch(say('idle', 'Ev-idle'))
      await dispatch({ ...say('denied', 'Ev-denied'), userId: 'U_MALLORY' })
      const entered = Promise.withResolvers<void>()
      const release = Promise.withResolvers<void>()
      const open = sdk.openSession.bind(sdk)
      sdk.openSession = async definition => {
        entered.resolve()
        await release.promise
        return open(definition)
      }
      const second = dispatch(say('run refine: next', 'Ev-next'))
      await entered.promise
      await dispatch(say('opening', 'Ev-opening'))
      release.resolve()
      await vi.waitFor(() => expect(jobs.get(keyFor('700.1'))?.activeRunId).toBeTruthy())
      sdk.completeSession(jobs.get(keyFor('700.1'))!.jobId!)
      await second
      const inputs = [...(queued ? ['queued'] : []), 'idle', 'opening', 'next']
      expect(h.replies).toEqual([
        presentUnauthorizedCommand(),
        inputs.map(input => `echo: ${input}`).join(''),
      ])
      expect(await deps.pending?.listPending(`thread:${keyFor('700.1')}`)).toEqual([])
    },
  )

  it.each(['accepted', 'rejected'])(
    'r10-25 waits for a delayed %s row across stop and resume before continuing FIFO',
    async outcome => {
      const { dispatch, deps } = await boot()
      const { jobs } = wired(deps)
      const sdk = h.sdk!
      h.callThrough = true
      const first = dispatch(say('run refine: first', 'Ev-first'))
      await vi.waitFor(() => expect(jobs.get(keyFor('700.1'))?.activeRunId).toBeTruthy())
      await dispatch(say('one', 'Ev-one'))
      await dispatch(say('two', 'Ev-two'))
      await dispatch(say('stop', 'Ev-stop'))
      await first
      await dispatch(say('resume', 'Ev-resume'))

      const entered = Promise.withResolvers<string>()
      const release = Promise.withResolvers<void>()
      const send = sdk.sendEvent.bind(sdk)
      const accepted: string[][] = []
      sdk.sendEvent = async (id, text) => {
        const hold = sdk.opened.length === 2
        if (!hold || outcome === 'accepted') {
          await send(id, text)
          accepted.push([id, text])
        }
        if (hold) {
          entered.resolve(id)
          await release.promise
          if (outcome === 'rejected') throw new ManagedAgentsSessionError('not delivered')
        }
      }
      const second = dispatch(say('run refine: interrupted', 'Ev-second'))
      const old = await entered.promise
      await dispatch(say('stop', 'Ev-stop2'))
      await dispatch(say('resume', 'Ev-resume2'))
      const third = dispatch(say('run refine: next', 'Ev-third'))
      await vi.waitFor(() => expect(sdk.opened).toHaveLength(3))
      const fresh = jobs.get(keyFor('700.1'))!.jobId!
      const beforeAck = await deps.pending!.listPending(`thread:${keyFor('700.1')}`)
      release.resolve()
      await second
      await vi.waitFor(() => expect(accepted.at(-1)).toEqual([fresh, 'next']))
      sdk.completeSession(fresh)
      await third

      expect(accepted).toEqual([
        [outcome === 'accepted' ? old : fresh, 'one'],
        [fresh, 'two'],
        [fresh, 'next'],
      ])
      expect(beforeAck).toEqual(['one', 'two'])
      expect(await deps.pending!.listPending(`thread:${keyFor('700.1')}`)).toEqual([])
    },
  )

  it.each([false, true])(
    'r10-26 reports a rejected open and completes the lease with pending stop %s',
    async stop => {
      const { dispatch, deps } = await boot()
      const { jobs } = wired(deps)
      const sdk = h.sdk!
      h.callThrough = true
      const entered = Promise.withResolvers<void>()
      const release = Promise.withResolvers<void>()
      const open = sdk.openSession.bind(sdk)
      sdk.openSession = async () => {
        entered.resolve()
        await release.promise
        throw new Error('private upstream details')
      }
      const event = say('run refine: 28', 'Ev-failed')
      const request = dispatch(event)
      await entered.promise
      if (stop) await dispatch(say('stop', 'Ev-stop'))
      release.resolve()
      await expect(request).resolves.toBeUndefined()
      expect(h.replies.filter(text => /try again|retry/i.test(text))).toHaveLength(1)
      expect(h.replies.join(' ')).not.toContain('private upstream details')
      expect(await deps.inputs.pendingCount(event.channelId, '700.1')).toBe(0)
      expect(await deps.inputs.recoverLeased()).toBe(0)
      expect(sdk.opened).toEqual([])

      sdk.openSession = open
      if (stop) {
        expect(jobs.get(keyFor('700.1'))?.blocks).toContain('manual_stop')
        expect(h.replies).toContain(presentStopConfirmed())
        await dispatch(say('run refine: blocked', 'Ev-blocked'))
        expect(sdk.opened).toEqual([])
        await dispatch(say('resume', 'Ev-resume'))
      }
      const retry = dispatch(say('run refine: retry', 'Ev-retry'))
      await vi.waitFor(() => expect(jobs.get(keyFor('700.1'))?.activeRunId).toBeTruthy())
      sdk.completeSession(jobs.get(keyFor('700.1'))!.jobId!)
      await retry
      expect(h.replies.at(-1)).toBe('echo: retry')
    },
  )
  it('r10-27 counts stopped inputs once alongside unprocessed mentions until delivery', async () => {
    const { dispatch, deps } = await boot()
    const { jobs } = wired(deps)
    h.callThrough = true
    const first = dispatch(say('run refine: first', 'Ev-first'))
    await vi.waitFor(() => expect(jobs.get(keyFor('700.1'))?.activeRunId).toBeTruthy())
    await dispatch(say('one', 'Ev-one'))
    await dispatch(say('two', 'Ev-two'))
    await dispatch(say('stop', 'Ev-stop'))
    await first
    await dispatch(say('status', 'Ev-status'))
    expect(h.replies.at(-1)).toContain('Pending inputs: 2')
    await deps.inputs.register({ ...say('pending', 'Ev-pending'), threadTs: '700.1' })
    await deps.pending!.append('C_FOO_TAG:another', 'unrelated')
    await dispatch(say('status', 'Ev-again'))
    expect(h.replies.at(-1)).toContain('Pending inputs: 3')

    await dispatch(say('resume', 'Ev-resume'))
    const second = dispatch(say('run refine: next', 'Ev-next'))
    await vi.waitFor(() => expect(jobs.get(keyFor('700.1'))?.activeRunId).toBeTruthy())
    h.sdk!.completeSession(jobs.get(keyFor('700.1'))!.jobId!)
    await second
    await dispatch(say('status', 'Ev-after'))
    expect(h.replies.at(-1)).toContain('Pending inputs: 1')
  })

  it('r9-16 keeps a disconnected live session stoppable if close fails', async () => {
    const { dispatch, deps } = await boot()
    const { jobs, execution } = wired(deps)
    const sdk = h.sdk!
    const disconnect = Promise.withResolvers<void>()
    vi.spyOn(sdk, 'events').mockImplementation(async function* () {
      yield { type: 'started' }
      await disconnect.promise
    })
    vi.spyOn(sdk, 'closeSession').mockRejectedValueOnce(new Error('offline'))
    h.callThrough = true
    const running = dispatch(say('run refine: 28', 'Ev-disconnect'))
    await vi.waitFor(() => expect(jobs.get(keyFor('700.1'))?.activeRunId).toBeTruthy())
    const { activeRunId, jobId } = jobs.get(keyFor('700.1'))!
    disconnect.resolve()
    await running

    expect(await execution.isCapabilityValid(activeRunId!)).toBe(false)
    await sdk.sendEvent(jobId!, 'still live')
    expect(jobs.get(keyFor('700.1'))).toMatchObject({ status: 'open', jobId, activeRunId })
    await dispatch(say('stop', 'Ev-retry'))
    await expect(sdk.sendEvent(jobId!, 'late')).rejects.toThrow('closed')
    expect(h.replies.at(-1)).toBe(presentStopConfirmed())
  })

  it.each(['completed', 'live', 'close unavailable'])(
    'r8-14 revokes a %s session after the first input rejects and allows retry after closure',
    async state => {
      const { dispatch, deps } = await boot()
      const { jobs, execution } = wired(deps)
      const sdk = h.sdk!
      const revoke = vi.spyOn(execution, 'revokeGrants')
      const close = vi.spyOn(sdk, 'closeSession')
      if (state === 'close unavailable') close.mockRejectedValueOnce(new Error('offline'))
      vi.spyOn(sdk, 'sendEvent').mockImplementationOnce(async id => {
        if (state === 'completed') sdk.completeSession(id)
        throw new Error('input rejected')
      })
      h.callThrough = true
      const failure = await dispatch(say('run refine: 28', 'Ev-error')).catch(error => error)
      const jobId = jobs.get(keyFor('700.1'))!.jobId!
      const runId = `run-${jobId}`
      expect(await execution.isCapabilityValid(runId)).toBe(false)
      expect(revoke).toHaveBeenCalledWith(runId)
      expect(failure).toBeUndefined()
      expect(h.replies).toHaveLength(state === 'close unavailable' ? 2 : 1)
      if (state === 'completed') expect(close).not.toHaveBeenCalled()
      if (state === 'close unavailable') {
        expect(h.replies).toContain('Sandbox changes were not saved as a patch.')
        expect(jobs.get(keyFor('700.1'))).toMatchObject({ activeRunId: runId, stopPending: true })
        await dispatch(say('stop', 'Ev-retry-stop'))
        await dispatch(say('resume', 'Ev-resume'))
      }
      await expect(sdk.sendEvent(jobId, 'late')).rejects.toThrow('closed')
      expect(jobs.get(keyFor('700.1'))?.activeRunId).toBeNull()
      const retry = dispatch(say('run refine: retry', 'Ev-again'))
      await vi.waitFor(() => expect(sdk.opened).toHaveLength(2))
      sdk.completeSession(jobs.get(keyFor('700.1'))!.jobId!)
      await retry
    },
  )

  it.each(['completeSession', 'failSession', 'dropSession'] as const)(
    'r8-14 releases capability and grants on %s',
    async end => {
      const { dispatch, deps } = await boot()
      const { jobs, execution } = wired(deps)
      const revokeGrants = vi.spyOn(execution, 'revokeGrants')
      h.callThrough = true
      const running = dispatch(say('run refine: 28', 'Ev-terminal'))
      await vi.waitFor(() => expect(jobs.get(keyFor('700.1'))?.activeRunId).toBeTruthy())
      const { activeRunId, jobId } = jobs.get(keyFor('700.1'))!
      expect(await execution.isCapabilityValid(activeRunId!)).toBe(true)
      h.sdk![end](jobId!)
      await running
      expect(await execution.isCapabilityValid(activeRunId!)).toBe(false)
      expect(revokeGrants).toHaveBeenCalledWith(activeRunId)
      expect(jobs.get(keyFor('700.1'))).toMatchObject({ status: 'done', activeRunId: null })
    },
  )
})
