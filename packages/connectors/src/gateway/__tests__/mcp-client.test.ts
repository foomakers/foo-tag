import { inspect } from 'node:util'
import { describe, expect, it, onTestFinished } from 'vitest'
import { HttpMcpClient, McpError, type McpServer } from '../mcp-client.js'
import { FakeMcpServer, textResult, type FakeMcpOptions } from '../../test-utils/index.js'

const KEY = 'sentinel-key-value'
const tools = [
  { name: 'get', description: 'Get one', inputSchema: { type: 'object', required: ['id'] } },
  { name: 'list' },
  { name: 'create' },
]

/** Set only where a timeout is expected: elsewhere a loaded machine would trip a short one. */
const SHORT_TIMEOUT = 400

async function serve(options: FakeMcpOptions = {}, timeoutMs?: number) {
  const fake = new FakeMcpServer({ tools, ...options })
  const url = await fake.listen()
  onTestFinished(() => fake.close())
  const server: McpServer = { url, key: KEY, headers: { 'X-Read-Only': 'true' } }
  return { fake, server, client: new HttpMcpClient({ timeoutMs }) }
}

const failure = (promise: Promise<unknown>): Promise<McpError> =>
  promise.then(
    () => Promise.reject(new Error('expected a failure')),
    (error: unknown) => error as McpError,
  )

describe.each([
  ['JSON', false],
  ['SSE', true],
])('HttpMcpClient over %s', (_, sse) => {
  it('initializes, then lists every page of tools', async () => {
    const { fake, server, client } = await serve({ sse, pageSize: 2 })
    expect(await client.listTools(server)).toEqual([
      { name: 'get', description: 'Get one', inputSchema: { type: 'object', required: ['id'] } },
      { name: 'list', description: '', inputSchema: { type: 'object' } },
      { name: 'create', description: '', inputSchema: { type: 'object' } },
    ])
    expect(fake.requests.map(r => r.method)).toEqual([
      'initialize',
      'notifications/initialized',
      'tools/list',
      'tools/list',
    ])
  })

  it('calls a tool with its arguments and returns the text', async () => {
    const { fake, server, client } = await serve({
      sse,
      onCall: (name, args) => textResult(`${name}:${JSON.stringify(args)}`),
    })
    expect(await client.callTool(server, 'get', { id: 7 })).toEqual({
      text: 'get:{"id":7}',
      isError: false,
    })
    expect(fake.calls).toEqual(['get'])
  })
})

describe('HttpMcpClient requests', () => {
  it('sends the key as a bearer token and the extra headers on every request', async () => {
    const { fake, server, client } = await serve()
    await client.callTool(server, 'get', {})
    for (const { headers } of fake.requests) {
      expect(headers.get('authorization')).toBe(`Bearer ${KEY}`)
      expect(headers.get('x-read-only')).toBe('true')
      expect(headers.get('accept')).toBe('application/json, text/event-stream')
    }
  })

  it('continues with the protocol version the server negotiated', async () => {
    const { fake, server, client } = await serve({ protocol: '2025-03-26' })
    await client.callTool(server, 'get', {})
    expect(fake.requests.at(-1)?.headers.get('mcp-protocol-version')).toBe('2025-03-26')
  })

  it('joins text blocks, names other block types and keeps the error flag', async () => {
    const content = [
      { type: 'text', text: 'a' },
      { type: 'image', data: 'AAAA', mimeType: 'image/png' },
      { type: 'text', text: 'b' },
    ]
    const { server, client } = await serve({ onCall: () => ({ content, isError: true }) })
    expect(await client.callTool(server, 'get', {})).toEqual({
      text: 'a\n[image content omitted]\nb',
      isError: true,
    })
  })

  it('falls back to structured content when there is no content block', async () => {
    const { server, client } = await serve({
      onCall: () => ({ content: [], structuredContent: { total: 3 } }),
    })
    expect((await client.callTool(server, 'get', {})).text).toBe('{"total":3}')
  })
})

describe('HttpMcpClient failures', () => {
  const rpcError = () =>
    Response.json({ jsonrpc: '2.0', id: 2, error: { code: -32602, message: `bad ${KEY}` } })

  it.each<[string, McpError['kind'], string, () => Response | Promise<Response>]>([
    ['HTTP 401', 'unauthorized', 'tools/call', () => new Response(KEY, { status: 401 })],
    [
      'HTTP 401 at initialize',
      'unauthorized',
      'initialize',
      () => new Response(KEY, { status: 401 }),
    ],
    ['HTTP 403', 'upstream', 'tools/call', () => new Response(KEY, { status: 403 })],
    ['HTTP 500', 'upstream', 'tools/call', () => new Response(KEY, { status: 500 })],
    ['a JSON-RPC error', 'upstream', 'tools/call', rpcError],
    ['a body that is not JSON', 'upstream', 'tools/call', () => new Response(`<p>${KEY}</p>`)],
    [
      'a result without content',
      'upstream',
      'tools/call',
      () => Response.json({ jsonrpc: '2.0', id: 2, result: 1 }),
    ],
    ['a hanging server', 'timeout', 'tools/call', () => new Promise<Response>(() => {})],
    [
      'an event stream that never answers',
      'timeout',
      'tools/call',
      () =>
        new Response(new ReadableStream(), { headers: { 'content-type': 'text/event-stream' } }),
    ],
  ])(
    '%s is a typed %s error that carries neither key nor body',
    async (_, kind, method, respond) => {
      const { server, client } = await serve(
        { override: { [method]: respond } },
        kind === 'timeout' ? SHORT_TIMEOUT : undefined,
      )
      const error = await failure(client.callTool(server, 'get', {}))
      expect(error).toBeInstanceOf(McpError)
      expect(error.kind).toBe(kind)
      expect(inspect(error, { depth: 9, showHidden: true })).not.toContain(KEY)
    },
  )

  it('an unreachable server is an upstream error', async () => {
    const { fake, server, client } = await serve()
    await fake.close()
    expect((await failure(client.listTools(server))).kind).toBe('upstream')
  })

  it('does not follow a redirect with the key', async () => {
    const other = new FakeMcpServer()
    const target = await other.listen()
    onTestFinished(() => other.close())
    const { server, client } = await serve({
      override: {
        initialize: () => new Response(null, { status: 307, headers: { location: target } }),
      },
    })
    expect((await failure(client.listTools(server))).kind).toBe('upstream')
    expect(other.requests).toEqual([])
  })

  it('stops reading a response over the size limit', async () => {
    const { server, client } = await serve({ onCall: () => textResult('x'.repeat(6 * 1024 ** 2)) })
    expect((await failure(client.callTool(server, 'get', {}))).kind).toBe('upstream')
  })

  it('stops paging a server that never ends its tool list', async () => {
    const { server, client } = await serve(
      {
        override: {
          'tools/list': () =>
            Response.json({ jsonrpc: '2.0', id: 2, result: { tools: [], nextCursor: 'again' } }),
        },
      },
      SHORT_TIMEOUT,
    )
    expect(['timeout', 'upstream']).toContain((await failure(client.listTools(server))).kind)
  })
})
