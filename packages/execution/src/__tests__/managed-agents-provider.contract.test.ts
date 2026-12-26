import { ManagedAgentsSandboxProvider } from '../managed-agents/provider.js'
import { FakeManagedAgentsSdk } from '../test-utils/index.js'
import type { SandboxProvider } from '../sandbox-provider.js'
import { runKeptSandboxContract, runSandboxProviderContract } from './sandbox-provider-contract.js'

// The managed-agents provider is a SandboxProvider; it runs the SAME shared
// contract suite as the fake, proving it honors the #53 interface (ADR-004,
// AC-5/DoD). jobId === sessionId, so completion is driven on the fake SDK by id.
const sdks = new WeakMap<ManagedAgentsSandboxProvider, FakeManagedAgentsSdk>()

function makeProvider(): SandboxProvider {
  const sdk = new FakeManagedAgentsSdk()
  const provider = new ManagedAgentsSandboxProvider({
    sdk,
    resolveMount: async () => ({ commit: 'c0ffee', skills: ['skill-a'] }),
  })
  sdks.set(provider, sdk)
  return provider
}

function complete(provider: SandboxProvider, jobId: string): Promise<void> {
  const sdk = sdks.get(provider as ManagedAgentsSandboxProvider)
  if (sdk === undefined) throw new Error('no fake sdk registered for provider')
  sdk.completeSession(jobId)
  return Promise.resolve()
}

runSandboxProviderContract('ManagedAgentsSandboxProvider', makeProvider, complete)
runKeptSandboxContract('ManagedAgentsSandboxProvider', makeProvider, async (provider, jobId) =>
  sdks.get(provider as ManagedAgentsSandboxProvider)!.completeTurn(jobId),
)
