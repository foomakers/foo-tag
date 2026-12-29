import { mkdtemp, readdir, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, onTestFinished, vi } from 'vitest'
import { KEY, requester, setup } from './__tests__/harness.js'
import { message, rpc } from './__tests__/rpc.js'
import { createConnectorProxy } from './socket.js'

const get = message('call', { name: 'crm__get', input: { id: 'acme' } })

async function wire(options: Parameters<typeof setup>[0] = {}) {
  const s = await setup(options)
  const root = await mkdtemp(join(tmpdir(), 'cs-'))
  onTestFinished(() => rm(root, { recursive: true, force: true }))
  const proxy = createConnectorProxy({
    ...{ socketRoot: root, ttlMs: 60_000 },
    connectors: s.connectors,
  })
  const open = async (who: typeof requester | undefined = requester) => {
    const lease = await proxy.open(who)
    onTestFinished(() => lease.close())
    const ask = (body: unknown, token = lease.token) => rpc(lease.socket.hostPath, token, body)
    const result = async (body: unknown) => JSON.parse((await ask(body)).body).result
    return { ...lease, ask, result }
  }
  return { ...s, root, open }
}

describe('the Connector socket of a job', () => {
  it('fills the credential role and serves list and call through the gateway', async () => {
    const { open, audit, integrity } = await wire()
    const job = await open()
    job.activate('job-1')
    expect(job.socket.containerPath).toBe('/run/credential-proxy.sock')
    expect((await stat(job.socket.hostPath)).isSocket()).toBe(true)

    const { tools } = await job.result(message('list'))
    expect(tools.map((t: { name: string }) => t.name)).toEqual(['crm__get', 'crm__create'])
    expect(await job.result(get)).toEqual({ ok: true, content: 'Acme' })
    await job.result(message('call', { name: 'crm__create', input: { name: 'Acme' } }))
    expect(await integrity.getOperation(1)).toMatchObject({ runId: 'run-job-1' })
    const { channelId, threadTs, userId } = requester
    expect(await audit.list()).toMatchObject([
      { channelId, threadTs, userId, tool: 'get', outcome: 'ok' },
      { tool: 'create', outcome: 'ok' },
    ])
  })

  it('answers a refused tool as a result, before any key is read', async () => {
    const { open, events, outcomes } = await wire()
    const job = await open()
    job.activate('job-1')
    const archive = message('call', { name: 'crm__archive', input: {} })
    const content = 'tool crm__archive is not available'
    expect(await job.result(archive)).toEqual({ ok: false, content })
    expect(events).toEqual([])
    expect(await outcomes()).toEqual([['archive', 'rejected-grant']])
  })

  it('lists nothing and calls nothing for a run without a requester', async () => {
    const { root, server } = await wire()
    const proxy = createConnectorProxy({ socketRoot: root, ttlMs: 60_000 })
    const lease = await proxy.open()
    onTestFinished(() => lease.close())
    lease.activate('job-1')
    const ask = async (body: unknown) =>
      JSON.parse((await rpc(lease.socket.hostPath, lease.token, body)).body).result
    expect(await ask(message('list'))).toEqual({ tools: [] })
    expect(await ask(get)).toEqual({ ok: false, content: 'tool crm__get is not available' })
    expect(server.requests).toEqual([])
  })
})

describe('who may use the socket', () => {
  it('refuses the capability of another job, a wrong one, and a job not started yet', async () => {
    const { open, events } = await wire()
    const [first, second] = [await open(), await open()]
    expect((await first.ask(get)).status).toBe(403)
    first.activate('job-1')
    second.activate('job-2')
    for (const token of [second.token, '', 'x'])
      expect((await first.ask(get, token)).status).toBe(403)
    expect(events).toEqual([])
    expect((await first.ask(get)).status).toBe(200)
  })

  it('refuses an ended run and removes its socket', async () => {
    const { open, root, events } = await wire()
    const job = await open()
    job.activate('job-1')
    await job.close()
    await job.close()
    await expect(job.ask(get)).rejects.toThrow()
    expect(await readdir(root)).toEqual([])
    expect(events).toEqual([])
  })

  it('refuses an expired capability', async () => {
    const { open, events } = await wire()
    const job = await open()
    job.activate('job-1')
    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 60_001 })
    onTestFinished(() => void vi.useRealTimers())
    expect((await job.ask(get)).status).toBe(403)
    expect(events).toEqual([])
  })
})

describe('what the socket answers to a bad request', () => {
  it.each([
    ['not JSON', '{', -32600],
    ['no method', { jsonrpc: '2.0', id: 1 }, -32600],
    ['another method', message('toolsFor'), -32601],
    ['a call without a tool name', message('call', { input: {} }), -32602],
  ])('refuses %s', async (_, body, code) => {
    const { open, events } = await wire()
    const job = await open()
    job.activate('job-1')
    expect(JSON.parse((await job.ask(body)).body).error.code).toBe(code)
    expect(events).toEqual([])
  })

  it('never answers with the key or the detail of a failure', async () => {
    const failing = createConnectorProxy({
      ...{ socketRoot: tmpdir(), ttlMs: 60_000 },
      connectors: () => ({
        tools: () => Promise.reject(new Error(`store down ${KEY}`)),
        call: async () => ({ ok: true, content: '' }),
        uncertain: async () => [],
      }),
    })
    const lease = await failing.open(requester)
    onTestFinished(() => lease.close())
    lease.activate('job-1')
    const { body } = await rpc(lease.socket.hostPath, lease.token, message('list'))
    expect(JSON.parse(body).error.code).toBe(-32603)
    expect(body).not.toContain('store down')

    const leaking = await wire({ onCall: () => ({ content: [{ type: 'text', text: KEY }] }) })
    const job = await leaking.open()
    job.activate('job-1')
    expect((await job.ask(get)).body).not.toContain(KEY)
  })
})
