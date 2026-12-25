import type { NetworkRules } from '@learnn/shared'
import { openSqliteStorage } from '@learnn/storage-sqlite'
import { describe, expect, it } from 'vitest'
import type { SandboxSnapshot } from '../environment/start-plan.js'
import { FakeManagedAgentsSdk } from '../test-utils/index.js'
import { ManagedAgentsSandboxProvider, type Continuation } from './provider.js'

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
    const cloud = {
      store: openSqliteStorage().ports.config,
      logger: { info: (...args: unknown[]) => void logs.push(args) },
    }
    const provider = new ManagedAgentsSandboxProvider({
      sdk,
      resolveMount: async () => ({ commit: 'c', skills: [] }),
      ...(withCloud && { cloud }),
      ...over,
    })
    return { sdk, logs, provider }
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
