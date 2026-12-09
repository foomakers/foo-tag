import { describe, it, expect } from 'vitest'
import { FakeManagedAgentsSdk } from '../test-utils/index.js'
import type { ProxyAccess } from '../credential-proxy/session-provision.js'
import { ManagedAgentsSandboxProvider } from './provider.js'

const request = { channelId: 'C1', repo: 'o/r', prompt: 'go' }
const flush = () => new Promise<void>(resolve => setTimeout(resolve, 20))

/** A hand-built synchronous proxy access exposing its drop callback. */
function setup() {
  let drop: ((error: Error) => void) | undefined
  const access: ProxyAccess = {
    mcp: { url: 'https://x.example/mcp', token: 'tok' },
    revoke: () => undefined,
    onDrop: cb => {
      drop = cb
    },
  }
  const sdk = new FakeManagedAgentsSdk()
  const provider = new ManagedAgentsSandboxProvider({
    sdk,
    resolveMount: async () => ({ commit: 'c', skills: [] }),
    provisionProxy: () => access,
  })
  return { sdk, provider, drop: () => drop?.(new Error('lost')) }
}

describe('managed-agents session lifecycle — a drop is terminal, first terminal wins (r0-4)', () => {
  it('C-2: drop, then a late completion — result stays failed', async () => {
    const { provider, sdk, drop } = setup()
    const { jobId } = await provider.startJob(request)
    drop()
    await flush()
    sdk.completeSession(jobId)
    await flush()
    expect((await provider.result(jobId)).status).toBe('failed')
  })

  it('C-3: drop, then stop() — result stays failed and stop does not throw', async () => {
    const { provider, drop } = setup()
    const { jobId } = await provider.startJob(request)
    drop()
    await flush()
    await provider.stop(jobId)
    await flush()
    expect((await provider.result(jobId)).status).toBe('failed')
  })
})
