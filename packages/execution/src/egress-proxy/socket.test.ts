import type { EgressDenial, EgressDenials, NetworkRules } from '@learnn/shared'
import { openSqliteStorage } from '@learnn/storage-sqlite'
import { readdir, stat } from 'node:fs/promises'
import { describe, expect, it, onTestFinished } from 'vitest'
import { destination, send, temporaryRoot, tunnel } from './__tests__/client.js'
import { createEgressProxy } from './socket.js'

const ADDRESS = '140.82.121.4'
const listed: NetworkRules = { level: 'allowlist', domains: ['example.com'] }

async function wire({
  append,
  addresses = async () => [ADDRESS],
}: {
  append?: EgressDenials['append']
  addresses?: (name: string) => Promise<string[]>
} = {}) {
  const store = openSqliteStorage().ports.execution.egressDenials
  const upstream = await destination()
  const root = await temporaryRoot()
  const logs: [string, object, string][] = []
  const resolved: string[] = []
  const log = (level: string) => (entry: object, text: string) =>
    void logs.push([level, entry, text])
  const proxy = createEgressProxy({
    socketRoot: root,
    denials: { append: append ?? (row => store.append(row)) },
    logger: { warn: log('warn'), error: log('error') },
    resolve: name => {
      resolved.push(name)
      return addresses(name)
    },
    dial: upstream.dial,
  })
  const open = async (network: NetworkRules, job?: string) => {
    const lease = await proxy.open(network)
    onTestFinished(() => lease.close())
    if (job) lease.activate(job)
    const { hostPath } = lease.socket
    return {
      ...lease,
      connect: async (target: string) => (await tunnel(hostPath, target)).status,
      send: (target: string, options?: Parameters<typeof send>[2]) =>
        send(hostPath, target, options),
    }
  }
  return { ...upstream, root, logs, resolved, rows: () => store.rows(), open }
}

const denial = (over: Partial<EgressDenial> = {}) => ({
  ...{ run: 'run-job-1', host: 'evil.com', port: 443, reason: 'domain-not-allowed' },
  timestamp: expect.any(Number),
  ...over,
})

describe('the egress socket of a job', () => {
  it('fills the egress role and forwards to the pinned address, unrecorded', async () => {
    const { open, dialled, resolved, rows, logs } = await wire()
    const job = await open(listed, 'job-1')
    expect(job.socket.containerPath).toBe('/run/egress-proxy.sock')
    expect((await stat(job.socket.hostPath)).isSocket()).toBe(true)
    expect(await job.connect('example.com:443')).toBe(200)
    expect((await job.send('http://example.com/a')).status).toBe(201)
    expect(dialled).toEqual([
      [ADDRESS, 443],
      [ADDRESS, 80],
    ])
    expect(resolved).toEqual(['example.com', 'example.com'])
    expect([await rows(), logs]).toEqual([[], []])
  })

  it.each<[NetworkRules, string, Partial<EgressDenial>]>([
    [{ level: 'none' }, 'example.com:443', { host: 'example.com', reason: 'network-none' }],
    [listed, 'evil.com:443', {}],
    [{ level: 'open' }, 'evil.com:22', { port: 22, reason: 'port-not-allowed' }],
    [
      { level: 'open' },
      '169.254.169.254:80',
      { host: '169.254.169.254', port: 80, reason: 'address-not-public' },
    ],
  ])('under %j refuses %s, stored and logged', async (network, target, over) => {
    const { open, dialled, rows, logs } = await wire({ addresses: async name => [name] })
    const job = await open(network, 'job-1')
    expect(await job.connect(target)).toBe(403)
    expect(await rows()).toEqual([denial(over)])
    const { run, host, port, reason } = denial(over)
    const entry = { event: 'sandbox.egress.denied', runId: run, host, port, reason }
    expect(logs).toEqual([['warn', entry, 'egress denied']])
    expect(dialled).toEqual([])
  })

  it('records no path, header or body', async () => {
    const { open, rows, logs } = await wire()
    const job = await open(listed, 'job-1')
    const target = 'http://user:PRIVATE@evil.com/PRIVATE?q=PRIVATE'
    const options = { method: 'POST', headers: { 'x-a': 'PRIVATE' }, body: 'PRIVATE' }
    expect((await job.send(target, options)).status).toBe(403)
    expect(await rows()).toEqual([denial({ port: 80 })])
    expect(JSON.stringify([await rows(), logs])).not.toContain('PRIVATE')
  })

  it('answers only once the denial is stored', async () => {
    let stored = () => {}
    const pending = new Promise<void>(done => (stored = done))
    let appended = () => {}
    const reached = new Promise<void>(done => (appended = done))
    const { open } = await wire({
      append: () => {
        appended()
        return pending
      },
    })
    const job = await open(listed, 'job-1')
    let answered = false
    const answer = job.connect('evil.com:443').finally(() => (answered = true))
    await reached
    await new Promise(done => setTimeout(done, 20))
    expect(answered).toBe(false)
    stored()
    expect(await answer).toBe(403)
  })

  it('refuses even when the denial cannot be stored', async () => {
    const { open, dialled, logs } = await wire({ append: () => Promise.reject(new Error('down')) })
    const job = await open(listed, 'job-1')
    expect(await job.connect('evil.com:443')).toBe(403)
    expect(dialled).toEqual([])
    expect(logs.map(([level]) => level).sort()).toEqual(['error', 'warn'])
  })

  it('a name that does not resolve is no denial', async () => {
    const { open, rows } = await wire({ addresses: () => Promise.reject(new Error('ENOTFOUND')) })
    const job = await open(listed, 'job-1')
    expect(await job.connect('example.com:443')).toBe(502)
    expect(await rows()).toEqual([])
  })
})

describe('the lease', () => {
  it('refuses everything until its job is known, recording nothing', async () => {
    const { open, resolved, dialled, rows, logs } = await wire()
    const job = await open({ level: 'open' })
    expect(await job.connect('example.com:443')).toBe(403)
    expect([resolved, dialled, await rows(), logs]).toEqual([[], [], [], []])
    job.activate('job-1')
    expect(await job.connect('example.com:443')).toBe(200)
  })

  it('serves one job: its rules and its run', async () => {
    const { open, rows } = await wire()
    const first = await open(listed, 'job-1')
    const second = await open({ level: 'none' }, 'job-2')
    expect(await first.connect('example.com:443')).toBe(200)
    expect(await second.connect('example.com:443')).toBe(403)
    expect(await rows()).toMatchObject([{ run: 'run-job-2' }])
    expect(() => first.activate('job-3')).toThrow()
  })

  it('close removes the socket and cannot be undone', async () => {
    const { open, root } = await wire()
    const job = await open(listed)
    await job.close()
    await job.close()
    expect(await readdir(root)).toEqual([])
    await expect(job.send('http://example.com/')).rejects.toThrow()
    expect(() => job.activate('job-1')).toThrow()
  })
})
