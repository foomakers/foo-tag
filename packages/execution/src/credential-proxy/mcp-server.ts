import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import type { Pipeline } from './pipeline.js'

/** An MCP tool the proxy fronts: name → connector operation. */
export interface McpTool {
  readonly name: string
  readonly connector: string
  readonly operation: string
  readonly description: string
}

export interface McpHttpRequest {
  readonly authorization: string | undefined
  readonly body: unknown
}
export interface McpHttpResponse {
  readonly status: number
  readonly body: unknown
}

const PATH = '/mcp'
const bearer = (h: string | undefined): string | undefined =>
  h !== undefined && h.startsWith('Bearer ') ? h.slice(7) : undefined
const rpcError = (id: unknown, code: number, message: string): McpHttpResponse => ({
  status: 200,
  body: { jsonrpc: '2.0', id: id ?? null, error: { code, message } },
})
const rpcResult = (id: unknown, result: unknown): McpHttpResponse => ({
  status: 200,
  body: { jsonrpc: '2.0', id: id ?? null, result },
})

const ACCEPTED: McpHttpResponse = { status: 202, body: undefined }
const MAX_BODY = 1024 * 1024
const MAX_PATH = 512

const UNAUTHORIZED: McpHttpResponse = { status: 401, body: { error: 'unauthorized' } }

type Rpc = { id?: unknown; method?: unknown; params?: unknown }

function simpleMethod(method: string, id: unknown, tools: readonly McpTool[]): McpHttpResponse {
  if (method === 'initialize') {
    return rpcResult(id, {
      protocolVersion: '2025-03-26',
      capabilities: { tools: {} },
      serverInfo: { name: 'credential-proxy', version: '0.1.0' },
    })
  }
  if (method === 'tools/list') {
    const list = tools.map(t => ({
      name: t.name,
      description: t.description,
      inputSchema: { type: 'object' },
    }))
    return rpcResult(id, { tools: list })
  }
  if (method === 'ping') return rpcResult(id, {})
  return rpcError(id, -32601, 'method not found')
}

async function toolCall(
  pipeline: Pipeline,
  tools: readonly McpTool[],
  rpc: Rpc,
  token: string | undefined,
): Promise<McpHttpResponse> {
  const params = (rpc.params ?? {}) as { name?: unknown; arguments?: unknown }
  const tool = tools.find(t => t.name === params.name)
  const name = typeof params.name === 'string' ? params.name : ''
  const path = `${PATH}:tools/call:${name}`.slice(0, MAX_PATH)
  if (tool === undefined) {
    if (!(await pipeline.rejectGrant(token, 'POST', path))) return UNAUTHORIZED
    return rpcError(rpc.id, -32602, 'unknown tool')
  }
  const result = await pipeline.call({
    method: 'POST',
    path,
    token,
    connector: tool.connector,
    operation: tool.operation,
    args: params.arguments,
  })
  if (result.ok) {
    const text = JSON.stringify(result.result ?? null)
    return rpcResult(rpc.id, { content: [{ type: 'text', text }] })
  }
  if (result.reason === 'unauthenticated') return UNAUTHORIZED
  if (result.reason === 'not-granted') return { status: 403, body: { error: 'not granted' } }
  return rpcError(rpc.id, -32000, 'tool call failed')
}

/**
 * Thin MCP (JSON-RPC over HTTP) transport in front of the shared pipeline: it
 * extracts the capability token and maps `tools/call` onto a proxy call. No
 * tool logic, no keys here — auth/grant/injection live in the pipeline.
 */
export function createMcpHandler(
  pipeline: Pipeline,
  tools: readonly McpTool[],
): (req: McpHttpRequest) => Promise<McpHttpResponse> {
  return async ({ authorization, body }) => {
    const token = bearer(authorization)
    const rpc = (body ?? {}) as Rpc
    const method = typeof rpc.method === 'string' ? rpc.method : ''
    if (method === 'tools/call') return toolCall(pipeline, tools, rpc, token)
    const path = `${PATH}:${method}`.slice(0, MAX_PATH)
    if (!(await pipeline.authenticate(token, 'POST', path))) return UNAUTHORIZED
    if (rpc.id === undefined && method !== '') return ACCEPTED
    return simpleMethod(method, rpc.id, tools)
  }
}

export interface RunningMcpServer {
  /** Local URL of the MCP endpoint (what the tunnel exposes). */
  readonly url: string
  close(): Promise<void>
}

function requestListener(
  handler: (req: McpHttpRequest) => Promise<McpHttpResponse>,
): (req: IncomingMessage, res: ServerResponse) => void {
  return (req, res) => {
    const reply = (out: McpHttpResponse, extra: Record<string, string> = {}): void => {
      const json = out.body !== undefined
      res.writeHead(out.status, {
        ...(json ? { 'content-type': 'application/json' } : {}),
        ...extra,
      })
      res.end(json ? JSON.stringify(out.body) : undefined)
    }
    const cut = (out: McpHttpResponse, extra: Record<string, string> = {}): void => {
      reply(out, { connection: 'close', ...extra })
      req.destroy()
    }
    if (req.method !== 'POST')
      return cut({ status: 405, body: { error: 'method not allowed' } }, { allow: 'POST' })
    if (bearer(req.headers.authorization) === undefined) return cut(UNAUTHORIZED)
    if (Number(req.headers['content-length'] ?? 0) > MAX_BODY) {
      return cut({ status: 413, body: { error: 'payload too large' } })
    }
    const chunks: Buffer[] = []
    let size = 0
    req.on('data', (c: Buffer) => {
      size += c.length
      if (size > MAX_BODY) {
        chunks.length = 0
        if (!res.headersSent) cut({ status: 413, body: { error: 'payload too large' } })
        return
      }
      chunks.push(c)
    })
    req.on('end', () => {
      if (size > MAX_BODY) return
      void (async () => {
        let body: unknown
        try {
          body = JSON.parse(Buffer.concat(chunks).toString('utf8'))
        } catch {
          body = undefined
        }
        reply(await handler({ authorization: req.headers.authorization, body }))
      })().catch(() => {
        if (!res.headersSent) cut({ status: 500, body: { error: 'internal error' } })
        else req.destroy()
      })
    })
  }
}

/** Serve the handler over local HTTP (loopback only; the tunnel is the public face). */
export async function serveMcp(
  handler: (req: McpHttpRequest) => Promise<McpHttpResponse>,
  port = 0,
): Promise<RunningMcpServer> {
  const server = createServer(requestListener(handler))
  await new Promise<void>(resolve => server.listen(port, '127.0.0.1', resolve))
  const address = server.address()
  const boundPort = typeof address === 'object' && address !== null ? address.port : port
  return {
    url: `http://127.0.0.1:${boundPort}${PATH}`,
    close: () => new Promise<void>(resolve => server.close(() => resolve())),
  }
}
