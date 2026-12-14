import { describe, it, expect } from 'vitest'
import { FakeManagedAgentsSdk, FakeTunnel } from '../test-utils/index.js'
import { CapabilityAuthority } from '../credential-proxy/capability.js'
import { createProxyProvisioner, type ProxyAccess } from '../credential-proxy/session-provision.js'
import { ManagedAgentsSandboxProvider } from './provider.js'
import type { SandboxEvent } from '../sandbox-provider.js'

const request = { channelId: 'C1', repo: 'o/r', prompt: 'go' }
const LOCAL = 'http://127.0.0.1:1/mcp'
const flush = () => new Promise<void>(resolve => setTimeout(resolve, 20))

/** The PRODUCTION provisioner (createProxyProvisioner) over a FakeTunnel launcher. */
function setup() {
  const sdk = new FakeManagedAgentsSdk()
  const fake = new FakeTunnel()
  const authority = new CapabilityAuthority('s'.repeat(32))
  let n = 0
  const provisionProxy = createProxyProvisioner({
    authority,
    endpointUrl: () => LOCAL,
    launchTunnel: fake.launcher,
    ttlMs: 60_000,
    newId: () => `id${++n}`,
  } as Parameters<typeof createProxyProvisioner>[0])
  const provider = new ManagedAgentsSandboxProvider({
    sdk,
    resolveMount: async () => ({ commit: 'c', skills: [] }),
    provisionProxy,
  })
  const token = () => sdk.opened[0]?.mcp?.token
  return { sdk, fake, authority, provider, token }
}

/** A hand-built SYNCHRONOUS proxy access: revoke is only counted, never closes anything. */
function countingProxy() {
  let drop: ((error: Error) => void) | undefined
  const state = { revokes: 0 }
  const access: ProxyAccess = {
    mcp: { url: 'https://x.example/mcp', token: 'tok' },
    revoke: () => {
      state.revokes++
    },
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
  return { sdk, provider, state, drop: (m = 'lost') => drop?.(new Error(m)) }
}

async function drain(events: AsyncIterable<SandboxEvent>): Promise<SandboxEvent[]> {
  const out: SandboxEvent[] = []
  const all = (async () => {
    for await (const e of events) out.push(e)
  })()
  const timeout = new Promise<never>((_, reject) =>
    setTimeout(() => reject(new Error('event stream never ended')), 1000),
  )
  await Promise.race([all, timeout])
  return out
}

describe('managed-agents session lifecycle — tunnel tied to the session (r0-4)', () => {
  it('W-1: production provisioner — a mid-session tunnel drop fails the job and ends it', async () => {
    const { provider, fake } = setup()
    const { jobId } = await provider.startJob(request)
    fake.drop('connection lost')
    await drain(provider.events(jobId))
    expect((await provider.result(jobId)).status).toBe('failed')
  })

  it('W-2: production provisioner — after a drop the capability is revoked and the tunnel closed', async () => {
    const { provider, fake, authority, token } = setup()
    const { jobId } = await provider.startJob(request)
    const tok = token()
    fake.drop()
    await drain(provider.events(jobId))
    await flush()
    expect(authority.verify(tok)).toEqual({ ok: false, reason: 'revoked' })
    expect(fake.stopped).toBe(true)
  })

  it('W-3: production provisioner — stop() revokes the capability and closes the tunnel', async () => {
    const { provider, fake, authority, token } = setup()
    const { jobId } = await provider.startJob(request)
    const tok = token()
    await provider.stop(jobId)
    await flush()
    expect(authority.verify(tok)).toEqual({ ok: false, reason: 'revoked' })
    expect(fake.stopped).toBe(true)
  })

  it('W-4: production provisioner — a completed session closes the tunnel', async () => {
    const { provider, fake, sdk } = setup()
    const { jobId } = await provider.startJob(request)
    sdk.completeSession(jobId)
    await drain(provider.events(jobId))
    await flush()
    expect(fake.stopped).toBe(true)
  })

  it('W-5: production provisioner — a failed session open closes the tunnel it provisioned', async () => {
    const { provider, fake, sdk } = setup()
    sdk.openError = new Error('nope')
    await expect(provider.startJob(request)).rejects.toThrow('nope')
    await flush()
    expect(fake.stopped).toBe(true)
  })

  it('W-6: production provisioner — the tunnel opens on provision and the session gets its url + a valid token', async () => {
    const { provider, fake, sdk, authority, token } = setup()
    await provider.startJob(request)
    expect(fake.launched).toEqual([LOCAL])
    expect(sdk.opened[0]?.mcp?.url).toBe('https://fake-tunnel.example/mcp')
    expect(authority.verify(token()).ok).toBe(true)
  })

  it('W-7: provider-level — stop() calls revoke exactly once (single teardown)', async () => {
    const { provider, state } = countingProxy()
    const { jobId } = await provider.startJob(request)
    await provider.stop(jobId)
    await flush()
    expect(state.revokes).toBe(1)
  })

  it('W-8: provider-level — ProxyAccess.onDrop fails the job, ends the stream, revokes once', async () => {
    const { provider, state, drop } = countingProxy()
    const { jobId } = await provider.startJob(request)
    drop()
    await drain(provider.events(jobId))
    await flush()
    expect((await provider.result(jobId)).status).toBe('failed')
    expect(state.revokes).toBe(1)
  })

  it('r4-9: a dropped session (no terminal event) revokes once and stays disconnected', async () => {
    const { provider, sdk, state } = countingProxy()
    const { jobId } = await provider.startJob(request)
    sdk.dropSession(jobId)
    await drain(provider.events(jobId))
    await flush()
    expect(state.revokes).toBe(1)
    expect((await provider.result(jobId)).disconnected).toBe(true)
  })

  it('r4-10: a startTurn failure revokes the capability and rethrows', async () => {
    const { provider, sdk, state } = countingProxy()
    sdk.startTurn = async () => {
      throw new Error('turn failed')
    }
    await expect(provider.startJob(request)).rejects.toThrow('turn failed')
    expect(state.revokes).toBe(1)
  })

  it('stop() racing a stream loss closes the session once and revokes the proxy', async () => {
    const { sdk, provider, state } = countingProxy()
    let closes = 0
    const close = sdk.closeSession.bind(sdk)
    sdk.closeSession = async id => {
      closes++
      await flush()
      return close(id)
    }
    const { jobId } = await provider.startJob(request)
    const stopping = provider.stop(jobId)
    sdk.dropSession('fake-session-1')
    await stopping
    await drain(provider.events(jobId))
    await flush()
    expect(closes).toBe(1)
    expect(state.revokes).toBeGreaterThan(0)
  })
})
