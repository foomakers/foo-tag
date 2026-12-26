import { describe, it, expect } from 'vitest'
import { InMemoryFakeSandboxProvider } from '../test-utils/index.js'
import { runKeptSandboxContract, runSandboxProviderContract } from './sandbox-provider-contract.js'

// The fake is the first SandboxProvider implementation; it runs the shared
// contract suite that the real providers will reuse (ADR-004, AC-5).
const suite = [
  'InMemoryFakeSandboxProvider',
  () => new InMemoryFakeSandboxProvider(),
  (provider, jobId) => (provider as InMemoryFakeSandboxProvider).complete(jobId),
] satisfies Parameters<typeof runSandboxProviderContract>
runSandboxProviderContract(...suite)
runKeptSandboxContract(...suite)

describe('InMemoryFakeSandboxProvider specifics', () => {
  it('echoes each input as output and records it in the result', async () => {
    const provider = new InMemoryFakeSandboxProvider()
    const { jobId } = await provider.startJob({ channelId: 'C1', repo: 'o/r', prompt: 'go' })
    await provider.sendInput(jobId, 'one')
    await provider.sendInput(jobId, 'two')
    await provider.complete(jobId)
    expect((await provider.result(jobId)).output).toBe('echo: one\necho: two')
  })

  it('records the channel of every started job', async () => {
    const provider = new InMemoryFakeSandboxProvider()
    await provider.startJob({ channelId: 'C1', repo: 'o/r', prompt: 'a' })
    await provider.startJob({ channelId: 'C2', repo: 'o/r', prompt: 'b' })
    expect(provider.startedChannels).toEqual(['C1', 'C2'])
  })

  it('refuses input after the job is stopped', async () => {
    const provider = new InMemoryFakeSandboxProvider()
    const { jobId } = await provider.startJob({ channelId: 'C1', repo: 'o/r', prompt: 'go' })
    await provider.stop(jobId)
    await expect(provider.sendInput(jobId, 'late')).rejects.toThrow()
  })
})
