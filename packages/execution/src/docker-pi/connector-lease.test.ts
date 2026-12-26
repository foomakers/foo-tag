import { mkdtemp, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, onTestFinished, vi } from 'vitest'
import { KEY, requester, setup } from '../sandbox-connectors/__tests__/harness.js'
import { message, rpc } from '../sandbox-connectors/__tests__/rpc.js'
import { createConnectorProxy } from '../sandbox-connectors/socket.js'
import { FakeDockerRuntime, fakeProviderProxies } from '../test-utils/index.js'
import { DockerLifecycle } from './docker-lifecycle.js'
import { DockerPiSandboxProvider, type DockerPiProviderDeps } from './provider.js'

const job = { channelId: 'C1', repo: 'o/r', prompt: 'go', requester }
const get = message('call', { name: 'crm__get', input: {} })

async function wire(
  over: Partial<DockerPiProviderDeps> = {},
  options: Parameters<typeof setup>[0] = {},
) {
  const s = await setup(options)
  const root = await mkdtemp(join(tmpdir(), 'cl-'))
  onTestFinished(() => rm(root, { recursive: true, force: true }))
  const real = createConnectorProxy({
    ...{ socketRoot: root, ttlMs: 60_000 },
    connectors: s.connectors,
  })
  const leases: Awaited<ReturnType<typeof real.open>>[] = []
  const connectorProxy = {
    open: vi.fn(async (...args: Parameters<typeof real.open>) => {
      const lease = await real.open(...args)
      leases.push(lease)
      return lease
    }),
  }
  const runtime = new FakeDockerRuntime()
  const reports: unknown[][] = []
  const provider = new DockerPiSandboxProvider({
    ...{ ...fakeProviderProxies(), connectorProxy },
    lifecycle: new DockerLifecycle(runtime),
    logger: { error: (...args: unknown[]) => void reports.push(args) },
    resolveMount: async () => ({ commit: 'c', skills: [] }),
    prepareWorkspace: async () => join(root, 'job'),
    image: 'fixture',
    stopTimeoutMs: 1,
    ...over,
  })
  const call = (body = get) => rpc(leases[0]!.socket.hostPath, leases[0]!.token, body)
  return { ...s, root, runtime, provider, connectorProxy, leases, reports, call }
}

it("mounts the job's own Connector socket and serves it for the run of the job", async () => {
  const { provider, runtime, connectorProxy, leases, call, audit } = await wire()
  const { jobId } = await provider.startJob(job)
  expect(connectorProxy.open).toHaveBeenCalledExactlyOnceWith(requester)
  const { hostPath } = leases[0]!.socket
  expect(runtime.created[0]!.args).toContain(
    `type=bind,src=${hostPath},dst=/run/credential-proxy.sock,readonly`,
  )
  expect(JSON.parse((await call()).body).result).toEqual({ ok: true, content: 'Acme' })
  expect(await audit.list()).toMatchObject([{ threadTs: requester.threadTs, outcome: 'ok' }])
  await provider.stop(jobId)
})

it.each(['stop', 'settle'])('refuses calls and removes the socket after a %s', async end => {
  const { provider, runtime, call, root, events } = await wire()
  const { jobId } = await provider.startJob(job)
  if (end === 'stop') await provider.stop(jobId)
  else runtime.pis.get(jobId)!.settle()
  await Array.fromAsync(provider.events(jobId))
  await expect(call()).rejects.toThrow()
  expect(await readdir(root)).toEqual([])
  expect(events).toEqual([])
})

it.each(['stop', 'settle'])('reports a write left uncertain after a %s', async end => {
  const lost = { override: { 'tools/call': () => new Response(null, { status: 502 }) } }
  const { provider, runtime, call } = await wire({}, lost)
  const { jobId } = await provider.startJob(job)
  const answer = await call(message('call', { name: 'crm__create', input: {} }))
  expect(JSON.parse(answer.body).result).toEqual({ ok: false, content: expect.any(String) })
  if (end === 'stop') await provider.stop(jobId)
  else runtime.pis.get(jobId)!.settle()
  await Array.fromAsync(provider.events(jobId))
  const uncertain = [{ id: 1, type: 'crm.create', keyed: false }]
  expect(await provider.result(jobId)).toMatchObject({ uncertain })
})

it('leaves no socket behind when the container does not start', async () => {
  const { provider, runtime, root } = await wire()
  runtime.pingError = new Error('down')
  await expect(provider.startJob(job)).rejects.toMatchObject({ reason: 'docker-unavailable' })
  expect(await readdir(root)).toEqual([])
})

it('closes the model lease when the Connector socket cannot open', async () => {
  const close = vi.fn(async () => {})
  const { modelProxy } = fakeProviderProxies()
  const original = new Error('no socket')
  const { provider } = await wire({
    modelProxy: { open: async () => ({ ...(await modelProxy.open()), close }) },
    connectorProxy: { open: () => Promise.reject(original) },
  })
  await expect(provider.startJob(job)).rejects.toBe(original)
  expect(close).toHaveBeenCalledOnce()
})

it('reports a Connector lease that does not close without its detail, and ends the job', async () => {
  const { connectorProxy } = fakeProviderProxies()
  const close = () => Promise.reject(Object.assign(new Error(KEY), { code: 'EACCES' }))
  const { provider, runtime, reports } = await wire({
    connectorProxy: { open: async () => ({ ...(await connectorProxy.open()), close }) },
  })
  const { jobId } = await provider.startJob(job)
  runtime.pis.get(jobId)!.settle()
  await Array.fromAsync(provider.events(jobId))
  expect((await provider.result(jobId)).status).toBe('completed')
  const report = { event: 'sandbox.connector_lease.close.failed', jobId, errorCode: 'EACCES' }
  expect(reports).toEqual([[expect.objectContaining(report), 'connector lease cleanup failed']])
  expect(JSON.stringify(reports)).not.toContain(KEY)
})

it('revokes the idle socket and binds it to the next requester and run', async () => {
  const { provider, runtime, leases, call, audit, integrity } = await wire()
  const keep = { key: 't', minutes: 5 }
  const { jobId: sandboxId } = await provider.startJob({ ...job, keep })
  runtime.pis.get(sandboxId)!.settle()
  await Array.fromAsync(provider.events(sandboxId))
  expect((await call()).status).toBe(403)
  const { jobId } = await provider.startJob({
    ...job,
    requester: { ...requester, userId: 'U2' },
    keep: { ...keep, resume: { sandboxId } },
  })
  try {
    const { socket, token } = leases[1]!
    expect(socket).toEqual(leases[0]!.socket)
    expect((await call()).status).toBe(403)
    const create = message('call', { name: 'crm__create', input: {} })
    expect((await rpc(socket.hostPath, token, create)).status).toBe(200)
    expect(await audit.list()).toMatchObject([{ userId: 'U2' }])
    expect(await integrity.getOperation(1)).toMatchObject({ runId: `run-${jobId}` })
  } finally {
    await provider.stop(jobId)
  }
  await expect(call()).rejects.toThrow()
})
