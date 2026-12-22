import { describe, expect, it } from 'vitest'
import { FakeManagedAgentsSdk } from '../test-utils/index.js'
import { ManagedAgentsSandboxProvider, type Continuation } from './provider.js'
import type { SandboxEvent } from '../sandbox-provider.js'
import { assertNoKey } from '../credential-proxy/session-provision.js'

function setup(over: Partial<Continuation> = {}) {
  const sdk = new FakeManagedAgentsSdk()
  const saved: Parameters<Continuation['save']>[0][] = []
  const continuation: Continuation = {
    shouldYield: () => false,
    save: async state => void saved.push(state),
    sleep: async () => {},
    ...over,
  }
  const provider = new ManagedAgentsSandboxProvider({
    sdk,
    resolveMount: async () => ({ commit: 'c0ffee', skills: ['s'] }),
    continuation,
  })
  return { sdk, provider, saved }
}

const drain = async (events: AsyncIterable<SandboxEvent>) => {
  const all: SandboxEvent[] = []
  for await (const e of events) all.push(e)
  return all
}

describe('ManagedAgentsSandboxProvider in continuation mode', () => {
  it('opens a session with no mcp field, even if a proxy provisioner is wired', async () => {
    const { sdk, provider } = setup()
    const withProxy = new ManagedAgentsSandboxProvider({
      sdk,
      resolveMount: async () => ({ commit: 'c', skills: [] }),
      continuation: { shouldYield: () => false, save: async () => {} },
      provisionProxy: () => {
        throw new Error('must not be called')
      },
    })
    await provider.startJob({ channelId: 'C', repo: 'o/r', prompt: 'go' })
    await withProxy.startJob({ channelId: 'C', repo: 'o/r', prompt: 'go' })
    for (const definition of sdk.opened) expect('mcp' in definition).toBe(false)
    expect(() => assertNoKey(sdk.opened, ['sk-company-key'])).not.toThrow()
  })

  it('reads the run from history until it completes and returns the full output', async () => {
    const { sdk, provider } = setup()
    const { jobId } = await provider.startJob({ channelId: 'C', repo: 'o/r', prompt: 'go' })
    sdk.completeSession(jobId)
    const events = await drain(provider.events(jobId))
    expect(events.map(e => e.type)).toEqual(['output', 'completed'])
    expect(await provider.result(jobId)).toMatchObject({
      status: 'completed',
      output: 'echo: go',
    })
  })

  it('yields at the deadline: saves the cursor and reports a stopped, connected result', async () => {
    const { provider, saved } = setup({ shouldYield: () => true })
    const { jobId } = await provider.startJob({ channelId: 'C', repo: 'o/r', prompt: 'go' })
    await drain(provider.events(jobId))
    expect(saved).toEqual([
      {
        sessionId: jobId,
        cursor: expect.any(String),
        answeredToolIds: [],
        progressText: expect.any(String),
        yielded: true,
      },
    ])
    const result = await provider.result(jobId)
    expect(result.status).toBe('stopped')
    expect(result.disconnected).toBeUndefined()
  })

  it('interrupts a session it holds no job for', async () => {
    const { sdk, provider } = setup()
    const { jobId } = await provider.startJob({ channelId: 'C', repo: 'o/r', prompt: 'go' })
    await provider.interruptSession(jobId)
    const outcome = await provider.resumeJob({
      sessionId: jobId,
      answeredToolIds: [],
      shouldYield: () => false,
      sleep: async () => {},
    })
    expect(outcome.status).toBe('stopped')
    expect(sdk).toBeDefined()
  })

  it('relays each output once across polls', async () => {
    const { sdk, provider } = setup()
    const { jobId } = await provider.startJob({ channelId: 'C', repo: 'o/r', prompt: 'go' })
    sdk.emitOutput(jobId, 'a')
    const seen: string[] = []
    let polls = 0
    await provider.resumeJob({
      sessionId: jobId,
      answeredToolIds: [],
      onOutput: async t => void seen.push(t),
      shouldYield: () => ++polls > 2,
      sleep: async () => {},
    })
    expect(seen.filter(t => t === 'a')).toEqual(['a'])
  })
})
