import { describe, it, expect, afterEach } from 'vitest'
import { CapabilityAuthority } from './capability.js'
import { InMemoryAuditSink, toAuditRecord, type AuditRecord } from './audit.js'
import { createPipeline } from './pipeline.js'
import { createMcpHandler, serveMcp, type McpTool, type RunningMcpServer } from './mcp-server.js'
import { createProxyProvisioner, assertNoKey } from './session-provision.js'
import { openTunnel, TunnelDroppedError } from './tunnel.js'
import { FakeTunnel, FakeUpstream } from '../test-utils/index.js'

const REAL_KEY = 'lin_api_REALKEY_1234567890'
const tools: McpTool[] = [
  { name: 'linear_create_issue', connector: 'linear', operation: 'createIssue', description: 'x' },
  { name: 'linear_delete_team', connector: 'linear', operation: 'deleteTeam', description: 'x' },
]

function setup(now: () => number = Date.now) {
  const authority = new CapabilityAuthority('test-secret-0123456789', now)
  const audit = new InMemoryAuditSink()
  const upstream = new FakeUpstream()
  const pipeline = createPipeline({
    authority,
    grants: { linear: ['createIssue'] },
    keys: c => (c === 'linear' ? REAL_KEY : undefined),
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
  const call = (name: string, authorization: string | undefined) =>
    handler({
      authorization,
      body: {
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name, arguments: { t: 'a' } },
      },
    })
  return { authority, audit, upstream, handler, access, call, bearer: `Bearer ${access.mcp.token}` }
}

describe('credential proxy authorization matrix', () => {
  it('AC-2: valid capability + granted op succeeds, key injected server-side only', async () => {
    const s = setup()
    const res = await s.call('linear_create_issue', s.bearer)
    expect(res.status).toBe(200)
    expect(s.upstream.calls).toEqual([
      { connector: 'linear', operation: 'createIssue', args: { t: 'a' }, key: REAL_KEY },
    ])
    expect(JSON.stringify(res.body)).not.toContain(REAL_KEY)
    expect(s.audit.records[0]).toMatchObject({ outcome: 'ok', method: 'POST' })
  })

  it.each([
    ['no token', undefined],
    ['forged token', 'Bearer abc.def'],
    ['non-bearer', 'Basic xyz'],
  ])('AC-3: %s rejected fail-closed, no key injected, audited', async (_n, auth) => {
    const s = setup()
    const res = await s.call('linear_create_issue', auth)
    expect(res.status).toBe(401)
    expect(s.upstream.calls).toEqual([])
    expect(s.audit.records.map(r => r.outcome)).toEqual(['rejected-auth'])
  })

  it('AC-3: operation not granted rejected even with a valid capability', async () => {
    const s = setup()
    const res = await s.call('linear_delete_team', s.bearer)
    expect(res.status).toBe(403)
    expect(s.upstream.calls).toEqual([])
    expect(s.audit.records.map(r => r.outcome)).toEqual(['rejected-grant'])
  })

  it('AC-3: unknown tool with a valid token is a protocol error; without a token 401', async () => {
    const s = setup()
    const ok = await s.call('nope', s.bearer)
    expect(ok.body).toMatchObject({ error: { code: -32602 } })
    expect((await s.call('nope', undefined)).status).toBe(401)
    expect(s.upstream.calls).toEqual([])
  })

  it('AC-4: expired capability rejected', async () => {
    let t = 0
    const s = setup(() => t)
    t = 60_000
    expect((await s.call('linear_create_issue', s.bearer)).status).toBe(401)
    expect(s.upstream.calls).toEqual([])
  })

  it('AC-4: ended session (revoked) rejected', async () => {
    const s = setup()
    s.access.revoke()
    expect((await s.call('linear_create_issue', s.bearer)).status).toBe(401)
    expect(s.upstream.calls).toEqual([])
  })

  it('no key configured / upstream failure: clean failure, audited, no leak', async () => {
    const s = setup()
    s.upstream.failWith = new Error(`boom ${REAL_KEY}`)
    const res = await s.call('linear_create_issue', s.bearer)
    expect(res.body).toMatchObject({ error: { code: -32000 } })
    expect(JSON.stringify(res.body)).not.toContain(REAL_KEY)
    expect(s.audit.records.map(r => r.outcome)).toEqual(['upstream-error'])
  })

  it('initialize and tools/list need a valid token', async () => {
    const s = setup()
    const list = await s.handler({ authorization: s.bearer, body: { id: 1, method: 'tools/list' } })
    expect(JSON.stringify(list.body)).toContain('linear_create_issue')
    const init = await s.handler({ authorization: s.bearer, body: { id: 1, method: 'initialize' } })
    expect(init.status).toBe(200)
    expect(
      (await s.handler({ authorization: undefined, body: { id: 1, method: 'tools/list' } })).status,
    ).toBe(401)
    expect(
      (await s.handler({ authorization: s.bearer, body: { id: 1, method: 'x' } })).body,
    ).toMatchObject({
      error: { code: -32601 },
    })
  })

  it('audit rows hold method, path, outcome, bytes — never bodies', async () => {
    const s = setup()
    await s.call('linear_create_issue', s.bearer)
    const row = s.audit.records[0] as AuditRecord
    expect(Object.keys(row).sort()).toEqual(['bytes', 'method', 'outcome', 'path'])
    expect(JSON.stringify(s.audit.records)).not.toContain('"t":"a"')
    expect(Object.keys(toAuditRecord({ ...row, body: 'secret' } as AuditRecord))).not.toContain(
      'body',
    )
  })

  it('AC-5: session config holds only endpoint + capability token, no company key', () => {
    const s = setup()
    expect(Object.keys(s.access.mcp).sort()).toEqual(['token', 'url'])
    expect(() => assertNoKey(s.access, [REAL_KEY])).not.toThrow()
    expect(() => assertNoKey({ env: { K: REAL_KEY } }, [REAL_KEY])).toThrow(/company key/)
  })
})

describe('MCP over real loopback HTTP', () => {
  let server: RunningMcpServer | undefined
  afterEach(async () => server?.close())

  it('authenticated call succeeds; unauthenticated gets 401', async () => {
    const s = setup()
    server = await serveMcp(s.handler)
    const post = (auth?: string) =>
      fetch(server!.url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...(auth ? { authorization: auth } : {}) },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: { name: 'linear_create_issue', arguments: {} },
        }),
      })
    expect((await post(s.bearer)).status).toBe(200)
    expect((await post()).status).toBe(401)
    const bad = await fetch(server.url, { method: 'POST', body: 'not json' })
    expect(bad.status).toBe(401)
    expect(s.upstream.calls).toHaveLength(1)
  })
})

describe('tunnel lifecycle', () => {
  it('start yields the public URL; close tears down', async () => {
    const fake = new FakeTunnel()
    const tunnel = await openTunnel(fake.launcher, 'http://127.0.0.1:1/mcp')
    expect(tunnel.url).toBe('https://fake-tunnel.example/mcp')
    tunnel.assertUp()
    await tunnel.close()
    expect(fake.stopped).toBe(true)
  })

  it('a drop surfaces as an error, no silent fallback', async () => {
    const fake = new FakeTunnel()
    const seen: Error[] = []
    const tunnel = await openTunnel(fake.launcher, 'http://127.0.0.1:1/mcp', e => seen.push(e))
    fake.drop('eof')
    expect(seen[0]).toBeInstanceOf(TunnelDroppedError)
    expect(() => tunnel.assertUp()).toThrow(/eof/)
    expect(tunnel.dropped).toBe(seen[0])
  })

  it('close then exit is not a drop', async () => {
    const fake = new FakeTunnel()
    const tunnel = await openTunnel(fake.launcher, 'http://127.0.0.1:1/mcp')
    await tunnel.close()
    fake.drop()
    expect(tunnel.dropped).toBeUndefined()
  })
})
