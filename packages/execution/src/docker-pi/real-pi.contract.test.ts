import { describe, it, expect } from 'vitest'
import { DockerLifecycle } from './docker-lifecycle.js'
import { NodeDockerRuntime } from './node-docker-runtime.js'
import { PiRpcAdapter } from './pi-rpc-adapter.js'

// Slow, opt-in: real Docker + real `pi@1.4.0 --mode rpc`. Not part of the fast
// gate; run on the learnn-tag host with
//   PI_REAL_CONTRACT=1 PI_IMAGE=<image with pi@1.4.0> PI_WORKSPACE=<dir> pnpm test
// Rerun on every pi version bump (RPC drift mitigation).
const enabled = process.env['PI_REAL_CONTRACT'] === '1'

describe.skipIf(!enabled)('real pi --mode rpc over a real container', () => {
  it('settles one turn end to end under the isolation profile', async () => {
    const lifecycle = new DockerLifecycle(new NodeDockerRuntime())
    const started = await lifecycle.start({
      image: process.env['PI_IMAGE'] ?? '',
      workspaceDir: process.env['PI_WORKSPACE'] ?? '',
      sockets: [],
      command: ['pi', '--mode', 'rpc', '--no-session'],
    })
    try {
      const adapter = new PiRpcAdapter(started.stdio)
      adapter.prompt('Reply with the single word: ok')
      const kinds: string[] = []
      for await (const o of adapter.events()) kinds.push(o.type)
      expect(kinds.at(-1)).toBe('settled')
    } finally {
      await lifecycle.stop(started.id)
    }
  }, 120_000)
})
