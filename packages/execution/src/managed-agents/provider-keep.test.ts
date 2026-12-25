import { describe, expect, it } from 'vitest'
import {
  PromptDeliveryUnknownError,
  SessionUnavailableError,
  type SandboxEvent,
  type StartJobRequest,
} from '../sandbox-provider.js'
import { FakeManagedAgentsSdk } from '../test-utils/index.js'
import {
  ManagedAgentsSandboxProvider,
  type Continuation,
  type ManagedAgentsProviderDeps,
} from './provider.js'
import { ManagedAgentsSessionError } from './sdk.js'
import { AnthropicManagedAgentsSdk, type FetchResponse } from './anthropic-managed-agents.js'

type Saved = Parameters<Continuation['save']>[0]

function setup(mode: 'stream' | 'history', over: Partial<ManagedAgentsProviderDeps> = {}) {
  const sdk = new FakeManagedAgentsSdk()
  const saved: Saved[] = []
  const deadline = { reached: false }
  const provider = new ManagedAgentsSandboxProvider({
    sdk,
    resolveMount: async () => ({ commit: 'c0ffee', skills: [] }),
    ...(mode === 'history' && {
      continuation: {
        shouldYield: () => deadline.reached,
        save: async state => void saved.push(state),
        sleep: async () => {},
      },
    }),
    ...over,
  })
  const start = (prompt: string, resume?: { sandboxId: string; cursor?: string }) => {
    const request: StartJobRequest = {
      ...{ channelId: 'C1', repo: 'o/r', prompt },
      snapshot: {
        ...{ environmentId: 'e1', agent: 'managed-agents', provider: 'anthropic', model: 'm' },
        ...{ setupScript: 'make setup', variables: [] },
      },
      keep: { key: 't', minutes: 0, ...(resume && { resume }) },
    }
    return provider.startJob(request)
  }
  const finish = async (jobId: string) => {
    const events: SandboxEvent[] = []
    for await (const event of provider.events(jobId)) events.push(event)
    return { events, result: await provider.result(jobId) }
  }
  /** A first run that ended; its session and where the next one continues. */
  const first = async () => {
    const { jobId } = await start('one')
    sdk.completeTurn(jobId)
    const { result } = await finish(jobId)
    return { sandboxId: jobId, ...result.kept }
  }
  return { sdk, provider, saved, deadline, start, finish, first }
}

describe.each(['stream', 'history'] as const)('the next run of a session (%s)', mode => {
  it('continues the same session: no new one, and only its own output', async () => {
    const { sdk, start, finish, first } = setup(mode)
    const resume = await first()
    const { jobId, restored } = await start('two', resume)
    expect(restored).toEqual({ state: 'same-session' })
    expect(sdk.opened).toHaveLength(1)
    sdk.completeTurn(resume.sandboxId)
    const { events, result } = await finish(jobId)
    expect(result).toMatchObject({ jobId, status: 'completed', output: 'echo: two' })
    expect(events.at(-1)).toEqual({ type: 'completed', jobId })
    // Neither the setup script nor the first request is sent again.
    const sent = (await sdk.readHistory(resume.sandboxId)).flatMap(({ event }) =>
      event?.type === 'input-received' ? [event.text] : [],
    )
    expect(sent.at(-1)).toBe('two')
  })

  it.each([400, 404, 409, 410])('a session that refuses it (%d) is unavailable', async status => {
    const { sdk, start, first } = setup(mode)
    const resume = await first()
    sdk.refuseSession(resume.sandboxId, status)
    await expect(start('two', resume)).rejects.toBeInstanceOf(SessionUnavailableError)
    expect(sdk.opened).toHaveLength(1)
  })

  it.each([401, 429, 500])('any other error (%d) is not', async status => {
    const { sdk, start, first } = setup(mode)
    const resume = await first()
    sdk.refuseSession(resume.sandboxId, status)
    const error = await start('two', resume).catch((e: unknown) => e)
    expect(error).toBeInstanceOf(ManagedAgentsSessionError)
    expect(error).not.toBeInstanceOf(SessionUnavailableError)
  })

  it('a failed or interrupted run does not leave a session to continue', async () => {
    const { sdk, provider, start, finish } = setup(mode)
    const failed = await start('one')
    sdk.failSession(failed.jobId, 'terminated')
    expect((await finish(failed.jobId)).result.kept).toBeUndefined()
    const stopped = await start('one')
    await provider.stop(stopped.jobId)
    expect((await provider.result(stopped.jobId)).kept).toBeUndefined()
  })

  it('a stop interrupts the session of a continued run', async () => {
    const { sdk, provider, start, first } = setup(mode)
    const resume = await first()
    const { jobId } = await start('two', resume)
    await provider.stop(jobId)
    expect((await sdk.readHistory(resume.sandboxId)).at(-1)?.event).toEqual({ type: 'stopped' })
  })
})

describe('a continued run read from history', () => {
  it('without a cursor starts over: earlier events could end it at once', async () => {
    const { start, first } = setup('history')
    const { sandboxId } = await first()
    await expect(start('two', { sandboxId })).rejects.toBeInstanceOf(SessionUnavailableError)
  })

  it('hands over as its own run, with where it began', async () => {
    const { sdk, provider, saved, deadline, start, finish, first } = setup('history')
    const resume = await first()
    deadline.reached = true
    const { jobId } = await start('two', resume)
    const { result } = await finish(jobId)
    expect(result).toMatchObject({ status: 'stopped', yielded: true })
    expect(result.kept).toBeUndefined()
    const from = resume.cursor
    expect(saved).toMatchObject([
      { sessionId: resume.sandboxId, jobId, from, progressText: 'echo: two', yielded: true },
    ])
    sdk.completeTurn(resume.sandboxId)
    const { cursor } = saved[0]!
    const outcome = await provider.resumeJob({
      ...{ sessionId: resume.sandboxId, answeredToolIds: [], shouldYield: () => false },
      ...{ cursor: cursor!, from: from! },
    })
    expect(outcome).toMatchObject({ status: 'completed', output: 'echo: two' })
  })

  it('an unconfirmed prompt is reported as such, never sent to a new session', async () => {
    const { sdk, start, first } = setup('history')
    const resume = await first()
    sdk.sendEvent = async () => {
      throw new TypeError('fetch failed')
    }
    await expect(start('two', resume)).rejects.toBeInstanceOf(PromptDeliveryUnknownError)
  })
})

it('a session that holds a proxy token is not kept: the token ends with its run', async () => {
  const revoke = () => {}
  const provisionProxy = () => ({ mcp: { url: 'https://proxy', token: 'fixture' }, revoke })
  const { sdk, start, finish } = setup('stream', { provisionProxy })
  const { jobId } = await start('one')
  sdk.completeTurn(jobId)
  expect((await finish(jobId)).result.kept).toBeUndefined()
})

describe('the next run through the real transport', () => {
  const resumeWith = (status: number) => {
    const response = (ok: boolean): FetchResponse => ({
      ...{ ok, status: ok ? 200 : status, json: async () => ({ data: [], next_page: null }) },
      body: (async function* () {})(),
    })
    const sdk = new AnthropicManagedAgentsSdk({
      ...{ agentId: 'agent', environmentId: 'env', apiKey: 'fixture' },
      fetch: async (_url, init) => response(init?.method !== 'POST'),
    })
    return setup('stream', { sdk }).start('two', { sandboxId: 'sesn_1', cursor: 'e1' })
  }

  it.each([400, 404, 409, 410])('a session that refuses it (%d) is unavailable', async status => {
    await expect(resumeWith(status)).rejects.toBeInstanceOf(SessionUnavailableError)
  })

  it('a server error leaves the delivery unconfirmed', async () => {
    await expect(resumeWith(500)).rejects.toBeInstanceOf(PromptDeliveryUnknownError)
  })
})
