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

describe('MCP controls — already-correct behaviour that must survive', () => {
  let server: RunningMcpServer | undefined
  afterEach(async () => server?.close())

  it('control: unauthenticated unknown tool stays 401 + rejected-auth', async () => {
    const s = setup()
    const res = await s.handler({
      authorization: undefined,
      body: { id: 1, method: 'tools/call', params: { name: 'nope' } },
    })
    expect(res.status).toBe(401)
    expect(s.audit.records.map(r => r.outcome)).toEqual(['rejected-auth'])
  })

  it('control: notification without a token is still 401', async () => {
    const s = setup()
    const res = await s.handler({
      authorization: undefined,
      body: { jsonrpc: '2.0', method: 'notifications/initialized' },
    })
    expect(res.status).toBe(401)
  })

  it('control: a small authenticated body is still served (200)', async () => {
    const s = setup()
    server = await serveMcp(s.spy)
    const r = await exchange(server.url, {
      headers: { authorization: s.bearer, 'content-type': 'application/json' },
      chunks: [Buffer.from(rpc({ jsonrpc: '2.0', id: 1, method: 'tools/list' }))],
    })
    expect(r.status).toBe(200)
    expect(r.text).toContain('linear_create_issue')
  })
})
