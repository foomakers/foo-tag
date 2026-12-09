import { describe, it, expect } from 'vitest'
import { FakeManagedAgentsSdk } from '../test-utils/index.js'
import { ManagedAgentsSandboxProvider, type MountResolver } from './provider.js'
import type { SandboxEvent } from '../sandbox-provider.js'

const mountOf =
  (commit: string, skills: readonly string[]): MountResolver =>
  async () => ({ commit, skills })

function makeProvider(resolve: MountResolver = mountOf('c0ffee', ['skill-a'])): {
  provider: ManagedAgentsSandboxProvider
  sdk: FakeManagedAgentsSdk
} {
  const sdk = new FakeManagedAgentsSdk()
  const provider = new ManagedAgentsSandboxProvider({ sdk, resolveMount: resolve })
  return { provider, sdk }
}

async function drain(events: AsyncIterable<SandboxEvent>): Promise<SandboxEvent[]> {
  const collected: SandboxEvent[] = []
  for await (const event of events) collected.push(event)
  return collected
}

describe('ManagedAgentsSandboxProvider — session open (AC-1)', () => {
  it('opens a session with the agent prompt+skills and the repo mounted at the recorded commit', async () => {
    const { provider, sdk } = makeProvider(mountOf('abc123', ['review', 'refactor']))
    await provider.startJob({
      channelId: 'C1',
      repo: 'learnn-com/learnn-tag',
      prompt: 'do the thing',
    })

    expect(sdk.opened).toEqual([
      {
        agent: { prompt: 'do the thing', skills: ['review', 'refactor'] },
        environment: { repo: 'learnn-com/learnn-tag', commit: 'abc123' },
      },
    ])
  })

  it('places no credential in the session definition (ADR-004 invariant)', async () => {
    const { provider, sdk } = makeProvider()
    await provider.startJob({ channelId: 'C1', repo: 'o/r', prompt: 'go' })
    expect(Object.keys(sdk.opened[0] ?? {})).toEqual(['agent', 'environment'])
  })

  it('surfaces a session-open failure instead of silently hanging (edge case)', async () => {
    const { provider, sdk } = makeProvider()
    sdk.openError = new Error('beta API error')
    await expect(provider.startJob({ channelId: 'C1', repo: 'o/r', prompt: 'go' })).rejects.toThrow(
      'beta API error',
    )
  })
})

describe('ManagedAgentsSandboxProvider — streamed conversation (AC-2, AC-3)', () => {
  it('sends a thread message to the session and streams its echoed output', async () => {
    const { provider, sdk } = makeProvider()
    const { jobId } = await provider.startJob({ channelId: 'C1', repo: 'o/r', prompt: 'go' })
    await provider.sendInput(jobId, 'hello')
    sdk.completeSession(jobId)
    const events = await drain(provider.events(jobId))
    const types = events.map(e => e.type)
    expect(types).toContain('input-received')
    expect(events.filter(e => e.type === 'output').map(e => 'text' in e && e.text)).toContain(
      'echo: hello',
    )
    expect(types.at(-1)).toBe('completed')
  })

  it('coalesces multiple streamed output chunks into one result output', async () => {
    const { provider, sdk } = makeProvider()
    const { jobId } = await provider.startJob({ channelId: 'C1', repo: 'o/r', prompt: 'go' })
    sdk.emitOutput(jobId, 'Hel')
    sdk.emitOutput(jobId, 'lo')
    sdk.completeSession(jobId)
    await drain(provider.events(jobId))
    expect((await provider.result(jobId)).output).toBe('Hello')
  })
})

describe('ManagedAgentsSandboxProvider — completion and termination (AC-4)', () => {
  it('derives a completed result from the stream, state owned by us not the provider', async () => {
    const { provider, sdk } = makeProvider()
    const { jobId } = await provider.startJob({ channelId: 'C1', repo: 'o/r', prompt: 'go' })
    sdk.completeSession(jobId)
    await drain(provider.events(jobId))
    expect((await provider.result(jobId)).status).toBe('completed')
  })

  it('terminates cleanly on stop and reports a stopped result', async () => {
    const { provider } = makeProvider()
    const { jobId } = await provider.startJob({ channelId: 'C1', repo: 'o/r', prompt: 'go' })
    await provider.stop(jobId)
    const events = await drain(provider.events(jobId))
    expect(events.at(-1)?.type).toBe('stopped')
    expect((await provider.result(jobId)).status).toBe('stopped')
  })

  it('has no result before the session is terminal', async () => {
    const { provider } = makeProvider()
    const { jobId } = await provider.startJob({ channelId: 'C1', repo: 'o/r', prompt: 'go' })
    await expect(provider.result(jobId)).rejects.toThrow()
  })

  it('refuses input after the session is terminal', async () => {
    const { provider, sdk } = makeProvider()
    const { jobId } = await provider.startJob({ channelId: 'C1', repo: 'o/r', prompt: 'go' })
    sdk.completeSession(jobId)
    await drain(provider.events(jobId))
    await expect(provider.sendInput(jobId, 'late')).rejects.toThrow()
  })
})

describe('ManagedAgentsSandboxProvider — stream drop / failure (edge cases)', () => {
  it('reports a failed result when the session fails mid-run, keeping partial output', async () => {
    const { provider, sdk } = makeProvider()
    const { jobId } = await provider.startJob({ channelId: 'C1', repo: 'o/r', prompt: 'go' })
    sdk.emitOutput(jobId, 'partial')
    sdk.failSession(jobId, 'beta stream error')
    await drain(provider.events(jobId))
    const result = await provider.result(jobId)
    expect(result.status).toBe('failed')
    expect(result.output).toBe('partial')
  })

  it('reports a failed result when the stream is dropped without a terminal event', async () => {
    const { provider, sdk } = makeProvider()
    const { jobId } = await provider.startJob({ channelId: 'C1', repo: 'o/r', prompt: 'go' })
    sdk.dropSession(jobId)
    await drain(provider.events(jobId))
    expect((await provider.result(jobId)).status).toBe('failed')
  })

  it('rejects operations on an unknown job', async () => {
    const { provider } = makeProvider()
    await expect(provider.result('nope')).rejects.toThrow()
    await expect(provider.sendInput('nope', 'x')).rejects.toThrow()
  })
})

describe('ManagedAgentsSandboxProvider — credential proxy access (#55)', () => {
  const access = (revoked: string[]) => () => ({
    mcp: { url: 'https://t.example/mcp', token: 'tok' },
    revoke: () => void revoked.push('r'),
  })

  it('opens the session with the proxy endpoint + token only', async () => {
    const sdk = new FakeManagedAgentsSdk()
    const revoked: string[] = []
    const provider = new ManagedAgentsSandboxProvider({
      sdk,
      resolveMount: mountOf('c', []),
      provisionProxy: access(revoked),
    })
    await provider.startJob({ channelId: 'C1', repo: 'o/r', prompt: 'go' })
    expect(sdk.opened[0]?.mcp).toEqual({ url: 'https://t.example/mcp', token: 'tok' })
    expect(Object.keys(sdk.opened[0] ?? {}).sort()).toEqual(['agent', 'environment', 'mcp'])
  })

  it('revokes the capability on stop and when the open fails', async () => {
    const sdk = new FakeManagedAgentsSdk()
    const revoked: string[] = []
    const provider = new ManagedAgentsSandboxProvider({
      sdk,
      resolveMount: mountOf('c', []),
      provisionProxy: access(revoked),
    })
    const { jobId } = await provider.startJob({ channelId: 'C1', repo: 'o/r', prompt: 'go' })
    await provider.stop(jobId)
    const afterStop = revoked.length
    expect(afterStop).toBeGreaterThan(0)
    sdk.openError = new Error('nope')
    await expect(
      provider.startJob({ channelId: 'C1', repo: 'o/r', prompt: 'go' }),
    ).rejects.toThrow()
    expect(revoked.length).toBeGreaterThan(afterStop)
  })
})
