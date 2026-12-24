export type McpErrorKind = 'unauthorized' | 'timeout' | 'upstream'

/** Carries a kind only: never the key, never an upstream body. */
export class McpError extends Error {
  constructor(
    readonly kind: McpErrorKind,
    readonly status?: number,
    /** The server answered with a JSON-RPC error: it refused the call. */
    readonly rejected = false,
  ) {
    super(`MCP ${kind} error`)
    this.name = 'McpError'
  }
}

export interface McpServer {
  url: string
  key: string
  headers?: Record<string, string>
}

export interface McpTool {
  name: string
  description: string
  inputSchema: Record<string, unknown>
}

export interface McpToolResult {
  text: string
  isError: boolean
}

export interface McpClient {
  listTools(server: McpServer): Promise<McpTool[]>
  callTool(server: McpServer, name: string, args: unknown): Promise<McpToolResult>
}

interface Options {
  fetch?: typeof globalThis.fetch
  timeoutMs?: number
}

interface Message {
  id?: number
  result?: unknown
  error?: unknown
}

type Obj = Record<string, unknown>

const MAX_BODY = 5 * 1024 ** 2
const MAX_PAGES = 50
const PROTOCOL = '2025-06-18'
const EVENT_END = /\r\n\r\n|\n\n|\r\r/
const LINE_END = /\r\n|\n|\r/

const upstream = () => new McpError('upstream')
const isObj = (value: unknown): value is Obj => typeof value === 'object' && value !== null

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text)
  } catch {
    throw upstream()
  }
}

function eventData(event: string): string {
  return event
    .split(LINE_END)
    .filter(line => line.startsWith('data:'))
    .map(line => line.slice(5).replace(/^ /, ''))
    .join('\n')
}

/** Message answering `id` in the buffered events, if complete; leaves the rest in `rest`. */
function findInEvents(buffer: string, id: number): { found?: Message; rest: string } {
  let rest = buffer
  for (let m = EVENT_END.exec(rest); m; m = EVENT_END.exec(rest)) {
    const data = eventData(rest.slice(0, m.index))
    rest = rest.slice(m.index + m[0].length)
    const message = data ? parseJson(data) : undefined
    if (isObj(message) && message['id'] === id) return { found: message as Message, rest }
  }
  return { rest }
}

async function readMessage(response: Response, id: number): Promise<Message> {
  const reader = response.body?.getReader()
  if (!reader) throw upstream()
  const stream = (response.headers.get('content-type') ?? '').includes('text/event-stream')
  const decoder = new TextDecoder()
  let text = ''
  let size = 0
  try {
    for (let chunk = await reader.read(); !chunk.done; chunk = await reader.read()) {
      size += chunk.value.byteLength
      if (size > MAX_BODY) throw upstream()
      text += decoder.decode(chunk.value, { stream: true })
      if (!stream) continue
      const { found, rest } = findInEvents(text, id)
      if (found) return found
      text = rest
    }
  } finally {
    await reader.cancel().catch(() => undefined)
  }
  return answer(stream ? findInEvents(`${text}\n\n`, id).found : parseJson(text), id)
}

function answer(message: unknown, id: number): Message {
  if (!isObj(message) || message['id'] !== id) throw upstream()
  return message as Message
}

export class HttpMcpClient implements McpClient {
  private readonly fetchImpl: typeof globalThis.fetch
  private readonly timeoutMs: number

  constructor({ fetch = globalThis.fetch, timeoutMs = 10_000 }: Options = {}) {
    this.fetchImpl = fetch
    this.timeoutMs = timeoutMs
  }

  async listTools(server: McpServer): Promise<McpTool[]> {
    return this.operation(server, async request => {
      const tools: McpTool[] = []
      let cursor: string | undefined
      for (let page = 0; page < MAX_PAGES; page++) {
        const result = await request('tools/list', cursor === undefined ? {} : { cursor })
        if (!isObj(result) || !Array.isArray(result['tools'])) throw upstream()
        tools.push(...result['tools'].map(toTool))
        cursor = typeof result['nextCursor'] === 'string' ? result['nextCursor'] : undefined
        if (cursor === undefined) return tools
      }
      throw upstream()
    })
  }

  async callTool(server: McpServer, name: string, args: unknown): Promise<McpToolResult> {
    return this.operation(server, async request =>
      toToolResult(await request('tools/call', { name, arguments: args })),
    )
  }

  private async operation<T>(
    server: McpServer,
    run: (request: (method: string, params: Obj) => Promise<unknown>) => Promise<T>,
  ): Promise<T> {
    const signal = AbortSignal.timeout(this.timeoutMs)
    const headers: Record<string, string> = {
      ...server.headers,
      authorization: `Bearer ${server.key}`,
      accept: 'application/json, text/event-stream',
      'content-type': 'application/json',
    }
    let nextId = 1
    const send = async (body: Obj, id?: number): Promise<unknown> => {
      const response = await this.fetchImpl(server.url, {
        method: 'POST',
        headers,
        body: JSON.stringify({ jsonrpc: '2.0', ...body, ...(id !== undefined && { id }) }),
        redirect: 'manual',
        signal,
      })
      if (response.status === 401) throw new McpError('unauthorized')
      if (!response.ok) throw new McpError('upstream', response.status)
      const session = response.headers.get('mcp-session-id')
      if (session) headers['mcp-session-id'] = session
      if (id === undefined) return void (await response.body?.cancel())
      const message = await readMessage(response, id)
      if (message.error !== undefined) throw new McpError('upstream', undefined, true)
      if (message.result === undefined) throw upstream()
      return message.result
    }
    const request = (method: string, params: Obj) => send({ method, params }, nextId++)
    try {
      const init = await request('initialize', {
        protocolVersion: PROTOCOL,
        capabilities: {},
        clientInfo: { name: 'foo-tag', version: '1.0.0' },
      })
      const version = isObj(init) ? init['protocolVersion'] : undefined
      headers['mcp-protocol-version'] = typeof version === 'string' ? version : PROTOCOL
      await send({ method: 'notifications/initialized' })
      return await run(request)
    } catch (error) {
      if (signal.aborted) throw new McpError('timeout')
      throw error instanceof McpError ? error : upstream()
    }
  }
}

function toTool(raw: unknown): McpTool {
  if (!isObj(raw) || typeof raw['name'] !== 'string') throw upstream()
  return {
    name: raw['name'],
    description: typeof raw['description'] === 'string' ? raw['description'] : '',
    inputSchema: isObj(raw['inputSchema']) ? raw['inputSchema'] : { type: 'object' },
  }
}

function toToolResult(raw: unknown): McpToolResult {
  if (!isObj(raw) || !Array.isArray(raw['content'])) throw upstream()
  const parts = raw['content'].map((block: unknown) => {
    if (!isObj(block)) return '[unknown content omitted]'
    return block['type'] === 'text' && typeof block['text'] === 'string'
      ? block['text']
      : `[${String(block['type'])} content omitted]`
  })
  const text =
    parts.length === 0 && raw['structuredContent'] !== undefined
      ? JSON.stringify(raw['structuredContent'])
      : parts.join('\n')
  return { text, isError: raw['isError'] === true }
}
