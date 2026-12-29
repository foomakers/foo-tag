import { createServer, type IncomingMessage, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { Readable } from 'node:stream'
import type { ReadableStream as WebStream } from 'node:stream/web'

export interface FakeMcpTool {
  name: string
  description?: string
  inputSchema?: Record<string, unknown>
}

export interface FakeMcpRequest {
  url: string
  method: string
  headers: Headers
  params: Record<string, unknown>
}

type CallHandler = (name: string, args: unknown) => unknown

const PROTOCOL = '2025-06-18'
const SESSION = 'session-1'

export interface FakeMcpOptions {
  tools?: FakeMcpTool[]
  /** Result of `tools/call`; default echoes the tool name. */
  onCall?: CallHandler
  /** Answer over an event stream that stays open after the response, like a real server. */
  sse?: boolean
  /** Protocol version the server negotiates; later requests must carry it. */
  protocol?: string
  /** Tools per `tools/list` page. */
  pageSize?: number
  /** Replace the response to one JSON-RPC method. */
  override?: Partial<Record<string, () => Response | Promise<Response>>>
}

/**
 * Streamable HTTP MCP server for tests. `fetch` serves it in-process for any URL; `listen` serves
 * it over a real local socket. It enforces the session and protocol headers after `initialize`.
 */
export class FakeMcpServer {
  readonly requests: FakeMcpRequest[] = []
  private server: Server | undefined

  constructor(readonly options: FakeMcpOptions = {}) {}

  private get protocol(): string {
    return this.options.protocol ?? PROTOCOL
  }

  /** Tool names called upstream, in order. */
  get calls(): string[] {
    return this.requests.filter(r => r.method === 'tools/call').map(r => String(r.params['name']))
  }

  readonly fetch: typeof globalThis.fetch = async (input, init) => {
    init?.signal?.throwIfAborted()
    const pending = this.handle(new Request(input, init))
    const signal = init?.signal
    if (!signal) return pending
    return new Promise<Response>((resolve, reject) => {
      signal.addEventListener('abort', () => reject(signal.reason), { once: true })
      pending.then(resolve, reject)
    })
  }

  async listen(): Promise<string> {
    const server = createServer(async (req, res) => {
      const response = await this.handle(await toRequest(req))
      res.writeHead(response.status, Object.fromEntries(response.headers))
      if (response.body) Readable.fromWeb(response.body as WebStream).pipe(res)
      else res.end()
    })
    this.server = server
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    return `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`
  }

  async close(): Promise<void> {
    this.server?.closeAllConnections()
    await new Promise<void>(resolve =>
      this.server ? this.server.close(() => resolve()) : resolve(),
    )
  }

  private async handle(request: Request): Promise<Response> {
    const message = (await request.json()) as {
      id?: number
      method: string
      params?: Record<string, unknown>
    }
    const { method, params = {} } = message
    this.requests.push({ url: request.url, method, headers: request.headers, params })
    const override = this.options.override?.[method]
    if (override) return override()
    if (method === 'initialize')
      return this.reply(message.id, { protocolVersion: this.protocol, capabilities: { tools: {} } })
    if (!this.inSession(request)) return new Response('missing session', { status: 400 })
    if (message.id === undefined) return new Response(null, { status: 202 })
    if (method === 'tools/list') return this.reply(message.id, this.page(params['cursor']))
    return this.reply(message.id, this.call(params))
  }

  private inSession(request: Request): boolean {
    return (
      request.headers.get('mcp-session-id') === SESSION &&
      request.headers.get('mcp-protocol-version') === this.protocol
    )
  }

  private page(cursor: unknown) {
    const tools = (this.options.tools ?? []).map(t => ({ inputSchema: { type: 'object' }, ...t }))
    const start = Number(cursor ?? 0)
    const end = start + (this.options.pageSize ?? 100)
    return {
      tools: tools.slice(start, end),
      ...(end < tools.length && { nextCursor: String(end) }),
    }
  }

  private call(params: Record<string, unknown>): unknown {
    const name = String(params['name'])
    return (this.options.onCall ?? textResult)(name, params['arguments'])
  }

  private reply(id: number | undefined, result: unknown): Response {
    const headers = { 'mcp-session-id': SESSION }
    const message = { jsonrpc: '2.0', id, result }
    return this.options.sse
      ? new Response(eventStream(message), {
          headers: { ...headers, 'content-type': 'text/event-stream' },
        })
      : Response.json(message, { headers })
  }
}

/** A successful text result, as `tools/call` returns it. */
export const textResult = (text: string) => ({ content: [{ type: 'text', text }] })

/** A notification first, then the response split mid-event over multi-line data; never closed. */
function eventStream(message: unknown): ReadableStream<Uint8Array> {
  const lines = JSON.stringify(message, null, 1).split('\n')
  const event = `event: message\r\n${lines.map(l => `data: ${l}\r\n`).join('')}\r\n`
  const notice = { jsonrpc: '2.0', method: 'notifications/progress', params: {} }
  const bytes = new TextEncoder().encode(
    `: ping\r\n\r\ndata: ${JSON.stringify(notice)}\r\n\r\n${event}`,
  )
  const middle = bytes.length - 25
  return new ReadableStream({
    start(controller) {
      controller.enqueue(bytes.slice(0, middle))
      setTimeout(() => controller.enqueue(bytes.slice(middle)), 5)
    },
  })
}

async function toRequest(req: IncomingMessage): Promise<Request> {
  const chunks: Buffer[] = []
  for await (const chunk of req as AsyncIterable<Buffer>) chunks.push(chunk)
  return new Request(`http://${req.headers.host}${req.url}`, {
    method: req.method ?? 'POST',
    headers: req.headers as Record<string, string>,
    body: Buffer.concat(chunks),
  })
}
