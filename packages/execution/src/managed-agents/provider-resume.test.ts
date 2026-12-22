import { describe, expect, it } from 'vitest'
import { FakeManagedAgentsSdk } from '../test-utils/index.js'
import { ManagedAgentsSandboxProvider } from './provider.js'

function setup() {
  const sdk = new FakeManagedAgentsSdk()
  const provider = new ManagedAgentsSandboxProvider({
    sdk,
    resolveMount: async () => ({ commit: 'c0ffee', skills: [] }),
  })
  return { sdk, provider }
}

const yieldNow = () => true
const never = () => false

describe('ManagedAgentsSandboxProvider.resumeJob', () => {
  it('yields at the deadline with a cursor, then continues from it and relays only new output', async () => {
    const { sdk, provider } = setup()
    const { jobId } = await provider.startJob({ channelId: 'C', repo: 'o/r', prompt: 'go' })
    sdk.emitOutput(jobId, 'a')
    const seen: string[] = []
    const first = await provider.resumeJob({
      sessionId: jobId,
      answeredToolIds: [],
      onOutput: async t => void seen.push(t),
      shouldYield: yieldNow,
      sleep: async () => {},
    })
    expect(first.status).toBe('yielded')
    expect(seen).toEqual(['a'])

    sdk.emitOutput(jobId, 'b')
    sdk.completeSession(jobId)
    const second = await provider.resumeJob({
      sessionId: jobId,
      cursor: first.cursor,
      answeredToolIds: first.answeredToolIds,
      onOutput: async t => void seen.push(t),
      shouldYield: never,
      sleep: async () => {},
    })
    expect(second.status).toBe('completed')
    expect(seen).toEqual(['a', 'b'])
    expect(second.output).toBe('ab')
  })

  it('answers a custom tool call once across invocations and redelivery', async () => {
    const { sdk, provider } = setup()
    const { jobId } = await provider.startJob({ channelId: 'C', repo: 'o/r', prompt: 'go' })
    sdk.emitToolCall(jobId, 't1', { change: 'x' })
    const inputs: unknown[] = []
    const base = {
      sessionId: jobId,
      proposeMemory: async (input: unknown) => {
        inputs.push(input)
        return 'posted' as const
      },
      shouldYield: yieldNow,
      sleep: async () => {},
    }
    const first = await provider.resumeJob({ ...base, answeredToolIds: [] })
    expect(first.answeredToolIds).toEqual(['t1'])
    expect(sdk.toolResults.map(r => r.id)).toEqual(['t1'])

    // The checkpoint write was lost: redelivery starts from nothing but remembers the answer.
    await provider.resumeJob({ ...base, answeredToolIds: first.answeredToolIds })
    await provider.resumeJob({ ...base, cursor: first.cursor, answeredToolIds: ['t1'] })
    expect(inputs).toEqual([{ change: 'x' }])
    expect(sdk.toolResults).toHaveLength(1)
  })

  it('reports each answered tool through onCheckpoint so a crash can resume', async () => {
    const { sdk, provider } = setup()
    const { jobId } = await provider.startJob({ channelId: 'C', repo: 'o/r', prompt: 'go' })
    sdk.emitToolCall(jobId, 't1', {})
    const saved: string[][] = []
    await provider.resumeJob({
      sessionId: jobId,
      answeredToolIds: [],
      proposeMemory: async () => 'posted',
      onCheckpoint: async c => void saved.push([...c.answeredToolIds]),
      shouldYield: yieldNow,
      sleep: async () => {},
    })
    expect(saved).toContainEqual(['t1'])
  })

  it('ends failed on a failed session and stopped on an interrupt', async () => {
    const { sdk, provider } = setup()
    const a = await provider.startJob({ channelId: 'C', repo: 'o/r', prompt: 'go' })
    sdk.failSession(a.jobId, 'boom')
    const failed = await provider.resumeJob({
      sessionId: a.jobId,
      answeredToolIds: [],
      shouldYield: never,
      sleep: async () => {},
    })
    expect(failed.status).toBe('failed')

    const b = await provider.startJob({ channelId: 'C', repo: 'o/r', prompt: 'go' })
    await sdk.closeSession(b.jobId)
    const stopped = await provider.resumeJob({
      sessionId: b.jobId,
      answeredToolIds: [],
      shouldYield: never,
      sleep: async () => {},
    })
    expect(stopped.status).toBe('stopped')
  })

  it('polls until new events arrive while the session runs', async () => {
    const { sdk, provider } = setup()
    const { jobId } = await provider.startJob({ channelId: 'C', repo: 'o/r', prompt: 'go' })
    let polls = 0
    const outcome = await provider.resumeJob({
      sessionId: jobId,
      answeredToolIds: [],
      shouldYield: never,
      sleep: async () => {
        if (++polls === 2) sdk.completeSession(jobId)
      },
    })
    expect(outcome.status).toBe('completed')
    expect(polls).toBe(2)
  })
})
