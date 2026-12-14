import { describe, it, expect } from 'vitest'
import { FakeManagedAgentsSdk } from '../test-utils/index.js'
import type { ProxyAccess } from '../credential-proxy/session-provision.js'
import { ManagedAgentsSandboxProvider } from './provider.js'
import type { SandboxEvent } from '../sandbox-provider.js'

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

async function collect(events: AsyncIterable<SandboxEvent>): Promise<SandboxEvent[]> {
  const out: SandboxEvent[] = []
  const all = (async () => {
    for await (const e of events) out.push(e)
  })()
  await Promise.race([all, flush()])
  return out
}

describe('managed-agents session lifecycle — first terminal wins — controls (r0-4)', () => {
  it('C-1: complete, then a drop — result stays completed', async () => {
    const { provider, sdk, drop } = setup()
    const { jobId } = await provider.startJob(request)
    sdk.completeSession(jobId)
    await collect(provider.events(jobId))
    drop()
    await flush()
    expect((await provider.result(jobId)).status).toBe('completed')
  })

  it('C-4: stop(), then a drop — result stays stopped, no extra failure', async () => {
    const { provider, drop } = setup()
    const { jobId } = await provider.startJob(request)
    const seen = collect(provider.events(jobId))
    await provider.stop(jobId)
    await flush()
    drop()
    await flush()
    expect((await provider.result(jobId)).status).toBe('stopped')
    expect((await seen).map(e => e.type)).not.toContain('failed')
  })
})
