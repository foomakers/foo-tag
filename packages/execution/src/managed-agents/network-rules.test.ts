import type { NetworkRules } from '@learnn/shared'
import { openSqliteStorage } from '@learnn/storage-sqlite'
import { describe, expect, it, vi } from 'vitest'
import type { SandboxSnapshot } from '../environment/start-plan.js'
import { FakeManagedAgentsSdk } from '../test-utils/index.js'
import { ManagedAgentsSandboxProvider, type Continuation } from './provider.js'
import { ManagedAgentsSessionError } from './sdk.js'

const base: SandboxSnapshot = {
  ...{ environmentId: 'e1', agent: 'managed-agents', provider: 'anthropic', model: 'claude-x' },
  ...{ setupScript: '', variables: [] },
}
const network: NetworkRules = { level: 'allowlist', domains: ['github.com'] }
const request = { channelId: 'C1', repo: 'o/r', prompt: 'go' }
const continuation: Continuation = { shouldYield: () => false, save: async () => {} }

describe.each([
  ['live', {}],
  ['continuation', { continuation }],
])('network rules of a session (%s)', (_, over) => {
  function setup(withCloud = true) {
    const sdk = new FakeManagedAgentsSdk()
    const logs: unknown[][] = []
    const { db, ports } = openSqliteStorage()
    const cloud = {
      store: ports.config,
      logger: { info: (...args: unknown[]) => void logs.push(args) },
    }
    const provider = new ManagedAgentsSandboxProvider({
      sdk,
      resolveMount: async () => ({ commit: 'c', skills: [] }),
      ...(withCloud && { cloud }),
      ...over,
    })
    return { sdk, logs, provider, db, store: cloud.store }
  }

  it('opens it in the cloud environment that has them, and logs what was applied', async () => {
    const { sdk, logs, provider } = setup()
    const { jobId } = await provider.startJob({ ...request, snapshot: { ...base, network } })
    expect(sdk.provisioned).toEqual([{ name: 'foo-tag e1', network }])
    expect(sdk.opened[0]?.environment).toEqual({ repo: 'o/r', commit: 'c', cloudId: 'env_1' })
    const applied = {
      event: 'sandbox.network.applied',
      sessionId: jobId,
      environmentId: 'e1',
      cloudId: 'env_1',
      network,
    }
    expect(logs).toEqual([[applied, 'network rules applied']])
  })

  it('keeps none while an overlapping start requests open before session creation', async () => {
    const { sdk, provider, logs } = setup()
    const start = (rules: NetworkRules) =>
      provider.startJob({ ...request, snapshot: { ...base, network: rules } })
    const none = { level: 'none' } as const
    await start(none)
    const paused = Promise.withResolvers<void>()
    const resume = Promise.withResolvers<void>()
    const open = sdk.openSession.bind(sdk)
    vi.spyOn(sdk, 'openSession').mockImplementationOnce(async definition => {
      paused.resolve()
      await resume.promise
      return open(definition)
    })
    const restricted = start(none)
    await paused.promise
    await start({ level: 'open' })
    resume.resolve()
    const { jobId } = await restricted

    expect(sdk.opened[1]?.environment.cloudId).not.toBe('env_1')
    expect(sdk.opened[2]?.environment.cloudId).toBe('env_1')
    expect(sdk.provisioned.filter(p => p.cloudId === 'env_1').map(p => p.network)).toEqual([none])
    expect(logs.at(-1)?.[0]).toMatchObject({ sessionId: jobId, cloudId: 'env_1', network: none })
  })

  it('retains none after a failed SQLite write for open', async () => {
    const { sdk, provider, logs, db, store } = setup()
    const start = (rules: NetworkRules) =>
      provider.startJob({ ...request, snapshot: { ...base, network: rules } })
    const none = { level: 'none' } as const
    await start(none)
    db.pragma('query_only = ON')
    await expect(start({ level: 'open' })).rejects.toThrow(/readonly/)
    db.pragma('query_only = OFF')
    expect(sdk.provisioned.at(-1)).toEqual({ name: 'foo-tag e1', network: { level: 'open' } })
    expect(await store.getCloudEnvironment('e1')).toEqual({ cloudId: 'env_1', network: none })

    const { jobId } = await start(none)
    expect(sdk.provisioned.at(-1)).toMatchObject({ cloudId: 'env_1', network: none })
    expect(sdk.opened).toHaveLength(2)
    expect(logs).toHaveLength(2)
    expect(logs.at(-1)?.[0]).toMatchObject({ sessionId: jobId, cloudId: 'env_1', network: none })
  })

  it('replaces a deleted cloud id when the same rules return after rollback', async () => {
    const { sdk, provider, logs, store } = setup()
    const job = { ...request, snapshot: { ...base, network } }
    await provider.startJob(job)
    await provider.startJob({ ...request, snapshot: base })
    const provision = vi.spyOn(sdk, 'provisionEnvironment')
    provision.mockRejectedValueOnce(new ManagedAgentsSessionError('missing', 404))
    const { jobId } = await provider.startJob(job)
    const fresh = { name: 'foo-tag e1', network }
    expect(provision.mock.calls).toEqual([[{ ...fresh, cloudId: 'env_1' }], [fresh]])
    expect(await store.getCloudEnvironment('e1')).toEqual({ cloudId: 'env_2', network })
    expect(sdk.opened.at(-1)?.environment.cloudId).toBe('env_2')
    expect(logs.at(-1)?.[0]).toMatchObject({ sessionId: jobId, cloudId: 'env_2', network })
  })

  it.each([403, 404, 503])('stops if cloud provisioning keeps failing with %i', async status => {
    const { sdk, provider, logs, store } = setup()
    const job = { ...request, snapshot: { ...base, network } }
    await provider.startJob(job)
    const provision = vi.spyOn(sdk, 'provisionEnvironment')
    provision.mockRejectedValue(new ManagedAgentsSessionError('failed', status))
    await expect(provider.startJob(job)).rejects.toMatchObject({ status })
    expect(provision).toHaveBeenCalledTimes(status === 404 ? 2 : 1)
    expect(await store.getCloudEnvironment('e1')).toEqual({ cloudId: 'env_1', network })
    expect(sdk.opened).toHaveLength(1)
    expect(logs).toHaveLength(1)
  })

  it('opens and logs no second session if cached rules cannot be confirmed', async () => {
    const { sdk, logs, provider } = setup()
    const job = { ...request, snapshot: { ...base, network } }
    await provider.startJob(job)
    sdk.provisionError = new Error('down')
    await expect(provider.startJob(job)).rejects.toThrow('down')
    expect(sdk.opened).toHaveLength(1)
    expect(logs).toHaveLength(1)
  })

  it.each([
    ['an environment without rules', { ...request, snapshot: base }],
    ['no environment', request],
  ])('keeps the configured cloud environment for %s', async (_name, job) => {
    const { sdk, logs, provider } = setup()
    await provider.startJob(job)
    expect(sdk.provisioned).toEqual([])
    expect(sdk.opened[0]?.environment).toEqual({ repo: 'o/r', commit: 'c' })
    expect(logs).toEqual([])
  })

  it('opens no session when they cannot be applied', async () => {
    const job = { ...request, snapshot: { ...base, network } }
    const failing = setup()
    failing.sdk.provisionError = new Error('down')
    await expect(failing.provider.startJob(job)).rejects.toThrow('down')
    const unable = setup(false)
    await expect(unable.provider.startJob(job)).rejects.toThrow(/network rules/)
    for (const { sdk, logs } of [failing, unable]) expect([sdk.opened, logs]).toEqual([[], []])
  })
})
