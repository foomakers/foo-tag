import { mkdtemp, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { request } from 'node:http'
import Database from 'better-sqlite3'
import { ProxyAuditStore } from '@learnn/storage-sqlite'
import { expect, it, vi } from 'vitest'
import type { BudgetContract } from './gate.js'
import { createModelProxy } from './run.js'

export function callSocket(socketPath: string, token: string, model: string) {
  return new Promise<number>((resolve, reject) => {
    const req = request(
      {
        socketPath,
        path: '/v1/messages?beta=true',
        method: 'POST',
        headers: { 'x-api-key': token },
      },
      res => {
        res
          .on('error', reject)
          .resume()
          .on('end', () => resolve(res.statusCode!))
      },
    )
    req.on('error', reject).end(JSON.stringify({ model, max_tokens: 10, stream: true }))
  })
}

it('mounts a per-run socket, rejects another lease and closes the socket on revocation', async () => {
  const db = new Database(':memory:')
  const root = await mkdtemp(join(tmpdir(), 'm-'))
  const paths: string[] = []
  const proxy = createModelProxy({
    audit: new ProxyAuditStore(db),
    socketRoot: root,
    model: 'claude',
    provider: 'anthropic',
    apiKey: 'service-key',
    ttlMs: 10000,
    budget: { requiresInputBound: () => false, check: () => ({ allowed: true }), record: () => 0 },
    transport: async (input, init) => {
      const path = new URL(new Request(input, init).url).pathname
      paths.push(path)
      if (path === '/v1/messages/count_tokens') return Response.json({ input_tokens: 1 })
      return new Response('data')
    },
  })
  const first = await proxy.open()
  const second = await proxy.open()
  try {
    first.activate('j', { id: 'r', generation: 1 })
    second.activate('j', { id: 'r', generation: 2 })
    expect((await stat(first.socket.hostPath)).isSocket()).toBe(true)
    expect(await callSocket(first.socket.hostPath, first.token, 'claude')).toBe(200)
    expect(paths.filter(path => path === '/v1/messages')).toHaveLength(1)
    const calls = paths.length
    expect(await callSocket(second.socket.hostPath, first.token, 'claude')).toBe(403)
    expect(paths).toHaveLength(calls)
    expect(
      db.prepare('SELECT job,run,generation,outcome FROM model_proxy_audit ORDER BY id').all(),
    ).toEqual([
      { job: 'j', run: 'r', generation: 1, outcome: 'forward' },
      { job: 'j', run: 'r', generation: 2, outcome: 'rejected-capability' },
    ])
    await first.close()
    await expect(callSocket(first.socket.hostPath, first.token, 'claude')).rejects.toThrow()
  } finally {
    await Promise.all([first.close(), second.close()])
    db.close()
    await rm(root, { recursive: true, force: true })
  }
})

it.each([
  { mode: 'on the same runner', restart: false },
  { mode: 'after a runner restart', restart: true },
])('reconciles a closed lease’s usage before checking the next run $mode', async ({ restart }) => {
  // 23:59 on 31 December in Rome; the retries run after midnight.
  const usedAt = Date.parse('2026-12-31T22:59:00Z')
  vi.useFakeTimers({ toFake: ['Date'], now: usedAt })
  const root = await mkdtemp(join(tmpdir(), 'm-'))
  const db = new Database(':memory:')
  let ledgerAvailable = false
  let charged = false
  const record = vi.fn<BudgetContract['record']>(async () => {
    if (!ledgerAvailable) throw new Error('ledger unavailable')
    charged = true
  })
  const check = vi.fn(() => ({ allowed: !charged }))
  const forward = vi.fn(() => Response.json({ usage: { input_tokens: 10, output_tokens: 5 } }))
  const options = {
    audit: new ProxyAuditStore(db),
    socketRoot: root,
    ...(restart && { settlementDir: join(root, 'settlements') }),
    model: 'claude',
    provider: 'anthropic',
    apiKey: 'service-key',
    ttlMs: 10000,
    budget: { requiresInputBound: () => false, check, record },
    transport: (async (input, init) =>
      new URL(new Request(input, init).url).pathname === '/v1/messages/count_tokens'
        ? Response.json({ input_tokens: 1 })
        : forward()) satisfies typeof fetch,
  }
  const proxy = createModelProxy(options)
  const first = await proxy.open()
  try {
    first.activate('j', { id: 'r1', generation: 1 })
    await expect(callSocket(first.socket.hostPath, first.token, 'claude')).rejects.toThrow()
    await first.close()
    vi.setSystemTime(new Date('2026-12-31T23:05:00Z'))

    const next = await (restart ? createModelProxy(options) : proxy).open()
    try {
      next.activate('j', { id: 'r2', generation: 1 })
      const generate = () => callSocket(next.socket.hostPath, next.token, 'claude')
      await expect(generate()).resolves.toBe(503)
      expect(check).toHaveBeenCalledOnce()

      ledgerAvailable = true
      await expect(generate()).resolves.toBe(403)
      expect(check).toHaveBeenCalledTimes(2)
      expect(forward).toHaveBeenCalledOnce()
      const [charge] = record.mock.calls[0] ?? []
      expect(charge).toEqual({
        jobId: 'j',
        runId: 'r1',
        model: 'claude',
        provider: 'anthropic',
        inputTokens: 10,
        outputTokens: 5,
        settlementId: expect.any(String),
        at: usedAt,
      })
      expect(record.mock.calls).toEqual([[charge], [charge], [charge]])
    } finally {
      await next.close()
    }
  } finally {
    vi.useRealTimers()
    await first.close()
    db.close()
    await rm(root, { recursive: true, force: true })
  }
})

it('leases the same socket to the next run with a new token; between runs it admits nobody', async () => {
  const db = new Database(':memory:')
  const root = await mkdtemp(join(tmpdir(), 'm-'))
  const proxy = createModelProxy({
    ...{ audit: new ProxyAuditStore(db), socketRoot: root, ttlMs: 10_000 },
    ...{ model: 'claude', provider: 'anthropic', apiKey: 'service-key' },
    budget: { requiresInputBound: () => false, check: () => ({ allowed: true }), record: () => 0 },
    transport: async (input, init) =>
      new URL(new Request(input, init).url).pathname === '/v1/messages/count_tokens'
        ? Response.json({ input_tokens: 1 })
        : new Response('data'),
  })
  const first = await proxy.open()
  const { socket } = first
  const call = (token: string) => callSocket(socket.hostPath, token, 'claude')
  try {
    const { ino } = await stat(socket.hostPath)
    first.activate('j', { id: 'r1', generation: 1 })
    expect(await call(first.token)).toBe(200)
    await first.close(true)
    expect(await call(first.token)).toBe(403)
    expect(() => first.activate('j')).toThrow()

    const next = await proxy.open(undefined, socket)
    expect(next.socket).toEqual(socket)
    expect(next.token).not.toBe(first.token)
    expect(await call(next.token)).toBe(403)
    next.activate('j', { id: 'r2', generation: 1 })
    expect(await call(next.token)).toBe(200)
    expect(await call(first.token)).toBe(403)
    // A container mounts the socket itself, not its path.
    expect((await stat(socket.hostPath)).ino).toBe(ino)
    await next.close()
    await expect(call(next.token)).rejects.toThrow()
    await expect(proxy.open(undefined, socket)).rejects.toThrow()
  } finally {
    await first.close()
    db.close()
    await rm(root, { recursive: true, force: true })
  }
})
