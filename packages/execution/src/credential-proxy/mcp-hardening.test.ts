import { describe, it, expect, afterEach } from 'vitest'
import { request } from 'node:http'
import { CapabilityAuthority } from './capability.js'
import { InMemoryAuditSink } from './audit.js'
import { createPipeline } from './pipeline.js'
import {
  createMcpHandler,
  serveMcp,
  type McpHttpRequest,
  type McpTool,
  type RunningMcpServer,
} from './mcp-server.js'
import { createProxyProvisioner } from './session-provision.js'
import { FakeUpstream } from '../test-utils/index.js'

const tools: McpTool[] = [
  { name: 'linear_create_issue', connector: 'linear', operation: 'createIssue', description: 'x' },
]

function setup() {
  const authority = new CapabilityAuthority('test-secret-0123456789', Date.now)
  const audit = new InMemoryAuditSink()
  const upstream = new FakeUpstream()
  const pipeline = createPipeline({
    authority,
    grants: { linear: ['createIssue'] },
    keys: () => 'k',
    upstream,
    audit,
  })
  const handler = createMcpHandler(pipeline, tools)
  const access = createProxyProvisioner({
    authority,
    endpointUrl: () => 'https://fake-tunnel.example/mcp',
    ttlMs: 60_000,
    newId: (
      n => () =>
        `id${++n}`
    )(0),
  })()
  const calls: McpHttpRequest[] = []
  const spy = async (r: McpHttpRequest) => {
    calls.push(r)
    return handler(r)
  }
  return { audit, upstream, handler, spy, calls, bearer: `Bearer ${access.mcp.token}` }
}

interface Reply {
  status?: number
  text: string
  error?: string
}

/** Raw HTTP exchange; resolves on the first response or on a socket error, never hangs. */
function exchange(
  url: string,
  opts: {
    method?: string
    headers?: Record<string, string | number>
    chunks?: Buffer[]
    end?: boolean
    waitMs?: number
  },
): Promise<Reply> {
  return new Promise(resolve => {
    const done = (r: Reply) => {
      clearTimeout(timer)
      req.destroy()
      resolve(r)
    }
    const req = request(url, { method: opts.method ?? 'POST', headers: opts.headers }, res => {
      const parts: Buffer[] = []
      res.on('data', (c: Buffer) => parts.push(c))
      res.on('end', () => done({ status: res.statusCode, text: Buffer.concat(parts).toString() }))
    })
    const timer = setTimeout(() => done({ text: '', error: 'no-response' }), opts.waitMs ?? 3000)
    req.on('error', e => done({ text: '', error: e.message }))
    for (const c of opts.chunks ?? []) req.write(c)
    if (opts.end !== false) req.end()
  })
}

const rpc = (body: unknown) => JSON.stringify(body)

describe('MCP handler — unknown tool audit (r0-1)', () => {
  it('valid bearer + tool not offered: rejected AND audited as rejected-grant, upstream untouched', async () => {
    const s = setup()
    const res = await s.handler({
      authorization: s.bearer,
      body: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'github_delete_repo' } },
    })
    expect(res.body).toMatchObject({ error: { code: -32602 } })
    expect(s.audit.records.map(r => r.outcome)).toEqual(['rejected-grant'])
    expect(s.upstream.calls).toEqual([])
  })

  it('audited path stays bounded for a huge unknown tool name (r0-2)', async () => {
    const s = setup()
    await s.handler({
      authorization: s.bearer,
      body: { id: 1, method: 'tools/call', params: { name: 'x'.repeat(50_000) } },
    })
    expect(s.audit.records).toHaveLength(1)
    expect(s.audit.records[0]?.path.length).toBeLessThanOrEqual(512)
  })
})

describe('MCP handler — notifications and ping (r0-3)', () => {
  it('valid bearer + notification (no id) is 202 Accepted, nothing audited as failure', async () => {
    const s = setup()
    const res = await s.handler({
      authorization: s.bearer,
      body: { jsonrpc: '2.0', method: 'notifications/initialized' },
    })
    expect(res.status).toBe(202)
    expect(s.audit.records.map(r => r.outcome)).not.toContain('rejected-auth')
  })

  it('valid bearer + ping answers an empty result', async () => {
    const s = setup()
    const res = await s.handler({
      authorization: s.bearer,
      body: { jsonrpc: '2.0', id: 7, method: 'ping' },
    })
    expect(res.status).toBe(200)
    expect(res.body).toEqual({ jsonrpc: '2.0', id: 7, result: {} })
  })
})

describe('MCP over loopback HTTP — protocol and body limits', () => {
  let server: RunningMcpServer | undefined
  afterEach(async () => server?.close())

  it('r0-3: POST notification over HTTP is 202 with an empty body', async () => {
    const s = setup()
    server = await serveMcp(s.spy)
    const body = rpc({ jsonrpc: '2.0', method: 'notifications/initialized' })
    const r = await exchange(server.url, {
      headers: { authorization: s.bearer, 'content-type': 'application/json' },
      chunks: [Buffer.from(body)],
    })
    expect(r.status).toBe(202)
    expect(r.text).toBe('')
  })

  it('r0-3: GET /mcp is 405 (no SSE stream offered)', async () => {
    const s = setup()
    server = await serveMcp(s.spy)
    const r = await exchange(server.url, { method: 'GET', headers: { authorization: s.bearer } })
    expect(r.status).toBe(405)
  })

  it('r0-2: missing bearer is answered 401 without waiting for the body', async () => {
    const s = setup()
    server = await serveMcp(s.spy)
    const r = await exchange(server.url, {
      headers: { 'content-type': 'application/json', 'content-length': 64 * 1024 * 1024 },
      chunks: [Buffer.alloc(1024, 97)],
      end: false,
    })
    expect(r.status).toBe(401)
  })

  it('r0-2: non-bearer scheme is answered 401 without waiting for the body', async () => {
    const s = setup()
    server = await serveMcp(s.spy)
    const r = await exchange(server.url, {
      headers: { authorization: 'Basic eHl6', 'content-length': 64 * 1024 * 1024 },
      chunks: [Buffer.alloc(1024, 97)],
      end: false,
    })
    expect(r.status).toBe(401)
  })

  it('r0-2: declared body over the cap (valid bearer) is 413 and never reaches the handler', async () => {
    const s = setup()
    server = await serveMcp(s.spy)
    const r = await exchange(server.url, {
      headers: { authorization: s.bearer, 'content-length': 64 * 1024 * 1024 },
      chunks: [Buffer.alloc(1024, 97)],
      end: false,
    })
    expect(r.status).toBe(413)
    expect(s.calls).toEqual([])
  })

  it('r0-2: streamed body over the cap (no content-length) is cut off and never reaches the handler', async () => {
    const s = setup()
    server = await serveMcp(s.spy)
    const r = await exchange(server.url, {
      headers: { authorization: s.bearer },
      chunks: Array.from({ length: 4 }, () => Buffer.alloc(1024 * 1024, 97)),
    })
    expect(r.status === 413 || r.error !== undefined).toBe(true)
    expect(r.error).not.toBe('no-response')
    expect(s.calls).toEqual([])
  })
})
