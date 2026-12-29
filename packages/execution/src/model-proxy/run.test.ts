import { mkdtemp, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { request } from 'node:http'
import Database from 'better-sqlite3'
import { openSqliteStorage, ProxyAuditStore } from '@learnn/storage-sqlite'
import { expect, it, onTestFinished, vi } from 'vitest'
import type { SandboxSnapshot } from '../environment/start-plan.js'
import type { BudgetContract } from './gate.js'
import { createModelProxy } from './run.js'

export function callSocket(socketPath: string, token: string, model: string, extra: object = {}) {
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
    req.on('error', reject).end(JSON.stringify({ model, max_tokens: 10, stream: true, ...extra }))
  })
}

const go: SandboxSnapshot = {
  environmentId: 'env-1',
  agent: 'pi',
  provider: 'opencode-go',
  model: 'minimax-m3',
  setupScript: '',
  variables: [],
}

function goProxy(enabled = true) {
  const { ports, close } = openSqliteStorage()
  onTestFinished(() => close())
  const audit = ports.execution.modelAudit
  const state = { allowed: true, key: 'go-fixture' as string | undefined }
  const checks: unknown[] = []
  const usage: unknown[] = []
  const keys: SandboxSnapshot[] = []
  const apiCalls: string[] = []
  const keyFor = async (snapshot: SandboxSnapshot) => {
    keys.push(snapshot)
    return state.key
  }
  const calls: Request[] = []
  const transport: typeof fetch = async (input, init) => {
    calls.push(new Request(input, init))
    return Response.json({ usage: { input_tokens: 10, output_tokens: 5 } })
  }
  const proxy = createModelProxy({
    audit,
    budget: {
      requiresInputBound: () => false,
      check: call => {
        checks.push(call)
        return { allowed: state.allowed }
      },
      record: row => usage.push(row),
    },
    socketRoot: tmpdir(),
    ttlMs: 30_000,
    model: 'claude',
    provider: 'anthropic',
    apiKey: 'default-fixture',
    routes: async () => {
      apiCalls.push('routes')
      return { apiKey: 'api-fixture', inputLimit: 1000 }
    },
    transport: async () => {
      apiCalls.push('transport')
      return new Response(null, { status: 503 })
    },
    ...(enabled && { openCodeGo: { keyFor, transport } }),
  })
  async function open(target = go) {
    const lease = await proxy.open(target)
    onTestFinished(() => lease.close())
    lease.activate('job')
    return lease
  }
  return { open, state, keys, calls, apiCalls, audit, checks, usage }
}

it('keeps Go disabled without its own transport, even with API routes and a default key', async () => {
  const { open, apiCalls } = goProxy(false)
  await expect(open()).rejects.toThrow('model route unavailable')
  expect(apiCalls).toEqual([])
})

it('requires an exact Go pi environment before resolving its key', async () => {
  const { open, keys, apiCalls } = goProxy()
  for (const invalid of [
    { agent: 'managed-agents' },
    { agent: 'claude-code' },
    { environmentId: '' },
    { environmentId: ' ' },
    { environmentId: undefined },
    { provider: 'opencode' },
  ])
    await expect(open({ ...go, ...invalid } as SandboxSnapshot)).rejects.toThrow(
      'model route unavailable',
    )
  expect(keys).toEqual([])
  expect(apiCalls).toEqual([])
})

it('never substitutes an API key for an unavailable Go key', async () => {
  const { open, state, keys, calls, apiCalls } = goProxy()
  for (const value of [undefined, '  ']) {
    state.key = value
    await expect(open()).rejects.toThrow('model route unavailable')
  }
  expect(keys).toEqual([go, go])
  expect(apiCalls).toEqual([])
  expect(calls).toEqual([])
})

it('lets a Go run finish after switch-off and gives the next authorized lease its own session', async () => {
  const { open, state, keys, calls, apiCalls } = goProxy()
  const first = await open()
  expect(keys).toEqual([go])
  const send = () => callSocket(first.socket.hostPath, first.token, go.model)
  expect(await send()).toBe(200)
  state.key = undefined
  await expect(open()).rejects.toThrow('model route unavailable')
  expect(await send()).toBe(200)
  state.key = 'new-fixture'
  const next = await open()
  expect(await callSocket(next.socket.hostPath, next.token, go.model)).toBe(200)
  expect(keys).toHaveLength(3)
  expect(calls.map(r => r.headers.get('x-api-key'))).toEqual([
    'go-fixture',
    'go-fixture',
    'new-fixture',
  ])
  const [a, b, c] = calls.map(r => r.headers.get('x-opencode-session'))
  expect(a).toBeTruthy()
  expect(a).toBe(b)
  expect(c).toBeTruthy()
  expect(c).not.toBe(a)
  expect(apiCalls).toEqual([])
})

it('checks the Go capability, route and budget before forwarding Messages', async () => {
  const { open, state, checks, usage, audit, calls, apiCalls } = goProxy()
  const { socket, token } = await open()
  const send = (extra = {}, key = token) => callSocket(socket.hostPath, key, go.model, extra)
  expect(await send({}, 'wrong')).toBe(403)
  const overrides = [
    { model: 'another' },
    { provider: 'anthropic' },
    { provider: 'openrouter' },
    { fallbacks: [] },
    { models: ['another'] },
    { mcp_servers: [] },
  ]
  for (const override of overrides) expect(await send(override)).toBe(403)
  state.allowed = false
  expect(await send()).toBe(403)
  expect(checks).toMatchObject([
    {
      jobId: 'job',
      provider: go.provider,
      model: go.model,
      maxOutputTokens: 10,
      promptTokens: 0,
    },
  ])
  expect((await audit.rows()).map(row => row.outcome)).toEqual([
    'rejected-capability',
    ...overrides.map(() => 'refused-provider'),
    'refused-budget',
  ])
  expect(calls).toEqual([])
  expect(apiCalls).toEqual([])
  expect(usage).toEqual([])
})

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
