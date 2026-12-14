import { describe, it, expect, afterEach } from 'vitest'
import { request } from 'node:http'
import { CapabilityAuthority } from './capability.js'
import { InMemoryAuditSink, type AuditSink } from './audit.js'
import { createPipeline } from './pipeline.js'
import { createMcpHandler, serveMcp, type McpTool, type RunningMcpServer } from './mcp-server.js'
import { FakeUpstream } from '../test-utils/index.js'

const tools: McpTool[] = [
  { name: 'linear_create_issue', connector: 'linear', operation: 'createIssue', description: 'x' },
]

const failing: AuditSink = {
  record() {
    throw new Error('The database connection is not open')
  },
}

function setup(audit: AuditSink) {
  const upstream = new FakeUpstream()
  const authority = new CapabilityAuthority('test-secret-0123456789', Date.now)
  const pipeline = createPipeline({
    authority,
    grants: { linear: ['createIssue'] },
    keys: () => 'k',
    upstream,
    audit,
  })
  const token = authority.issue({ jobId: 'j', runId: 'r', generation: 1, ttlMs: 60000 })
  return { upstream, token, handler: createMcpHandler(pipeline, tools) }
}

interface Reply {
  status?: number
  connection?: string
  text: string
  error?: string
}

function post(url: string, auth: string, body: unknown): Promise<Reply> {
  return new Promise(resolve => {
    const done = (r: Reply) => {
      clearTimeout(timer)
      req.destroy()
      resolve(r)
    }
    const req = request(
      url,
      { method: 'POST', headers: { authorization: auth, 'content-type': 'application/json' } },
      res => {
        const parts: Buffer[] = []
        res.on('data', (c: Buffer) => parts.push(c))
        res.on('end', () =>
          done({
            status: res.statusCode,
            connection: String(res.headers.connection),
            text: Buffer.concat(parts).toString(),
          }),
        )
      },
    )
    const timer = setTimeout(() => done({ text: '', error: 'no-response' }), 1500)
    req.on('error', e => done({ text: '', error: e.message }))
    req.end(JSON.stringify(body))
  })
}

const listCall = { jsonrpc: '2.0', id: 1, method: 'tools/list' }
const toolCall = (name: string) => ({
  jsonrpc: '2.0',
  id: 2,
  method: 'tools/call',
  params: { name, arguments: {} },
})

type Case = { label: string; token: (t: string) => string; body: unknown; outcome: string }
const cases: Case[] = [
  {
    label: 'tools/list forged bearer',
    token: () => 'forged.token',
    body: listCall,
    outcome: 'rejected-auth',
  },
  {
    label: 'tools/call forged bearer',
    token: () => 'forged.token',
    body: toolCall('linear_create_issue'),
    outcome: 'rejected-auth',
  },
  {
    label: 'tools/call unknown tool, valid capability',
    token: t => t,
    body: toolCall('nope'),
    outcome: 'rejected-grant',
  },
]

describe('MCP transport — audit sink failure is fail-closed (r1-8)', () => {
  let server: RunningMcpServer | undefined
  afterEach(async () => server?.close())

  for (const c of cases) {
    it(`witness: ${c.label} + throwing audit sink => 5xx answered, connection closed, no unhandled rejection, upstream untouched`, async () => {
      const s = setup(failing)
      server = await serveMcp(s.handler)
      const unhandled: unknown[] = []
      const onUnhandled = (e: unknown) => unhandled.push(e)
      process.on('unhandledRejection', onUnhandled)
      try {
        const r = await post(server.url, `Bearer ${c.token(s.token)}`, c.body)
        await new Promise(resolve => setTimeout(resolve, 50))
        expect(r.error).toBeUndefined()
        expect(r.status).toBeGreaterThanOrEqual(500)
        expect(r.status).toBeLessThan(600)
        expect(r.connection).toBe('close')
        expect(r.text).not.toContain('"k"')
        expect(unhandled).toEqual([])
        expect(s.upstream.calls).toEqual([])
      } finally {
        process.off('unhandledRejection', onUnhandled)
      }
    })

    it(`control: ${c.label} + healthy audit sink => answered and the rejection is audited`, async () => {
      const audit = new InMemoryAuditSink()
      const s = setup(audit)
      server = await serveMcp(s.handler)
      const r = await post(server.url, `Bearer ${c.token(s.token)}`, c.body)
      expect(r.status).toBeLessThan(500)
      expect(audit.records.map(x => x.outcome)).toEqual([c.outcome])
      expect(s.upstream.calls).toEqual([])
    })
  }
})
