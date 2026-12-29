import type { EgressDenial, NetworkRules } from '@learnn/shared'
import { readdir } from 'node:fs/promises'
import { join } from 'node:path'
import { expect, it, onTestFinished } from 'vitest'
import { send, temporaryRoot } from '../egress-proxy/__tests__/client.js'
import { createEgressProxy } from '../egress-proxy/socket.js'
import type { SandboxSnapshot } from '../environment/start-plan.js'
import { FakeDockerRuntime, fakeProviderProxies } from '../test-utils/index.js'
import { DockerLifecycle } from './docker-lifecycle.js'
import { DockerPiSandboxProvider, type DockerPiProviderDeps } from './provider.js'

const base = { environmentId: 'e1', agent: 'pi', setupScript: '', variables: [] } as const
const snapshot = (network?: NetworkRules): SandboxSnapshot => ({
  ...{ ...base, provider: 'anthropic', model: 'claude-x' },
  ...(network && { network }),
})
const job = (network?: NetworkRules) => ({
  ...{ channelId: 'C1', repo: 'o/r', prompt: 'go' },
  snapshot: snapshot(network),
})
const levels: NetworkRules[] = [
  { level: 'none' },
  { level: 'allowlist', domains: ['github.com'] },
  { level: 'open' },
]

async function wire(over: Partial<DockerPiProviderDeps> = {}) {
  const root = await temporaryRoot()
  const denials: EgressDenial[] = []
  const real = createEgressProxy({
    socketRoot: root,
    denials: { append: async row => void denials.push(row) },
    logger: { warn: () => {}, error: () => {} },
  })
  const leases: Awaited<ReturnType<typeof real.open>>[] = []
  const policies: NetworkRules[] = []
  const open = async (network: NetworkRules) => {
    policies.push(network)
    const lease = await real.open(network)
    onTestFinished(() => lease.close())
    leases.push(lease)
    return lease
  }
  const runtime = new FakeDockerRuntime()
  const reports: unknown[][] = []
  const provider = new DockerPiSandboxProvider({
    ...{ ...fakeProviderProxies(), egressProxy: { open } },
    lifecycle: new DockerLifecycle(runtime),
    logger: { error: (...args: unknown[]) => void reports.push(args) },
    resolveMount: async () => ({ commit: 'c', skills: [] }),
    prepareWorkspace: async () => join(root, 'job'),
    image: 'fixture',
    stopTimeoutMs: 1,
    ...over,
  })
  return { root, denials, leases, policies, runtime, reports, provider }
}

it('suspends egress while idle and attributes the same socket to the next run', async () => {
  const { provider, runtime, policies, leases, denials } = await wire()
  const keep = { key: 'thread', minutes: 30 }
  const first = await provider.startJob({ ...job({ level: 'none' }), keep })
  const { hostPath } = leases[0]!.socket
  runtime.pis.get(first.jobId)!.settle()
  await Array.fromAsync(provider.events(first.jobId))
  const refused = () => send(hostPath, 'http://127.0.0.1/')
  expect((await refused()).status).toBe(403)
  expect(denials).toEqual([])

  const next = await provider.startJob({
    ...job({ level: 'open' }),
    keep: { ...keep, resume: { sandboxId: first.jobId } },
  })
  expect(next).toMatchObject({ restored: { state: 'same-sandbox' } })
  expect(policies).toEqual([{ level: 'none' }])
  expect(runtime.commands.get(first.jobId)!.join(' ')).toContain('/run/egress-proxy.sock')
  expect((await refused()).status).toBe(403)
  expect(denials).toMatchObject([{ run: `run-${next.jobId}`, reason: 'network-none' }])
  await provider.stop(next.jobId)
})

it.each(levels)('mounts the egress socket of the job under %j', async network => {
  const { provider, runtime, policies, leases, denials } = await wire()
  const { jobId } = await provider.startJob(job(network))
  expect(policies).toEqual([network])
  const { hostPath } = leases[0]!.socket
  const mount = `type=bind,src=${hostPath},dst=/run/egress-proxy.sock,readonly`
  const { args } = runtime.created[0]!
  expect(args).toContain(mount)
  expect(args[args.indexOf('--network') + 1]).toBe('none')
  expect(runtime.commands.get(jobId)!.join(' ')).toContain('/run/egress-proxy.sock')
  // Bound to the job: its refusals carry its run.
  expect((await send(hostPath, 'http://127.0.0.1/')).status).toBe(403)
  expect(denials).toMatchObject([{ run: `run-${jobId}`, host: '127.0.0.1', port: 80 }])
  await provider.stop(jobId)
})

it.each([
  ['an environment without rules', job()],
  ['no environment', { channelId: 'C1', repo: 'o/r', prompt: 'go' }],
])('keeps the two sockets of before for %s', async (_, request) => {
  const { provider, runtime, policies } = await wire()
  const { jobId } = await provider.startJob(request)
  expect(policies).toEqual([])
  expect(runtime.created[0]!.args.filter(a => a.startsWith('type=bind'))).toHaveLength(3)
  expect(runtime.commands.get(jobId)!.join(' ')).not.toContain('egress-proxy.sock')
  await provider.stop(jobId)
})

it.each(['stop', 'settle'])('removes the socket after a %s', async end => {
  const { provider, runtime, root } = await wire()
  const { jobId } = await provider.startJob(job({ level: 'open' }))
  if (end === 'stop') await provider.stop(jobId)
  else runtime.pis.get(jobId)!.settle()
  await Array.fromAsync(provider.events(jobId))
  expect(await readdir(root)).toEqual([])
})

it('starts nothing when the egress proxy is unavailable, and closes the other leases', async () => {
  const { modelProxy, connectorProxy } = fakeProviderProxies()
  const closed: string[] = []
  const { provider, runtime } = await wire({
    modelProxy: {
      open: async () => ({
        ...(await modelProxy.open()),
        close: async () => void closed.push('model'),
      }),
    },
    connectorProxy: {
      open: async () => ({
        ...(await connectorProxy.open()),
        close: async () => void closed.push('connectors'),
      }),
    },
    egressProxy: { open: () => Promise.reject(new Error('no socket')) },
  })
  await expect(provider.startJob(job({ level: 'none' }))).rejects.toMatchObject({
    name: 'FailClosedError',
    reason: 'egress-unavailable',
  })
  expect(runtime.created).toEqual([])
  expect(closed.sort()).toEqual(['connectors', 'model'])
})

it('leaves no socket behind when the container does not start', async () => {
  const { provider, runtime, root } = await wire()
  runtime.pingError = new Error('down')
  await expect(provider.startJob(job({ level: 'none' }))).rejects.toMatchObject({
    reason: 'docker-unavailable',
  })
  expect(await readdir(root)).toEqual([])
})

it('reports an egress lease that does not close, without its detail, and ends the job', async () => {
  const { egressProxy } = fakeProviderProxies()
  const close = () => Promise.reject(Object.assign(new Error('detail'), { code: 'EACCES' }))
  const { provider, runtime, reports } = await wire({
    egressProxy: { open: async rules => ({ ...(await egressProxy.open(rules)), close }) },
  })
  const { jobId } = await provider.startJob(job({ level: 'none' }))
  runtime.pis.get(jobId)!.settle()
  await Array.fromAsync(provider.events(jobId))
  expect((await provider.result(jobId)).status).toBe('completed')
  const report = { event: 'sandbox.egress_lease.close.failed', jobId, errorCode: 'EACCES' }
  expect(reports).toEqual([[expect.objectContaining(report), 'egress lease cleanup failed']])
})
