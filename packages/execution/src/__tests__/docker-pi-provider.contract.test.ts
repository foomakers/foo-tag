import { fakeProviderProxies } from '../test-utils/fake-model-proxy.js'
import { DockerLifecycle } from '../docker-pi/docker-lifecycle.js'
import { DockerPiSandboxProvider } from '../docker-pi/provider.js'
import { FakeDockerRuntime } from '../test-utils/index.js'
import type { SandboxProvider } from '../sandbox-provider.js'
import { runKeptSandboxContract, runSandboxProviderContract } from './sandbox-provider-contract.js'

// docker-pi runs the SAME shared contract suite as the fake and managed-agents
// (AC-5), driven by a scripted fake pi. jobId === container id.
const runtimes = new WeakMap<DockerPiSandboxProvider, FakeDockerRuntime>()

function makeProvider(): SandboxProvider {
  const runtime = new FakeDockerRuntime()
  const provider = new DockerPiSandboxProvider({
    ...fakeProviderProxies(),
    lifecycle: new DockerLifecycle(runtime),
    resolveMount: async () => ({ commit: 'c0ffee', skills: [] }),
    prepareWorkspace: async () => '/data/job',
    image: 'learnn/pi:1.4.0',
  })
  runtimes.set(provider, runtime)
  return provider
}

function complete(provider: SandboxProvider, jobId: string): Promise<void> {
  const runtime = runtimes.get(provider as DockerPiSandboxProvider)
  if (runtime === undefined) throw new Error('no fake runtime registered for provider')
  runtime.pis.get(jobId)?.settle()
  return Promise.resolve()
}

runSandboxProviderContract('DockerPiSandboxProvider', makeProvider, complete)
runKeptSandboxContract('DockerPiSandboxProvider', makeProvider, complete)
