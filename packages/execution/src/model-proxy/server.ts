import { createServer, type IncomingMessage } from 'node:http'
import { once } from 'node:events'
import { pipeline } from 'node:stream/promises'

export interface ModelRequest {
  readonly method: string
  readonly path: string
  readonly token: string | string[] | undefined
  readonly beta: string | string[] | undefined
  readonly body: unknown
  readonly bytes: number
}

/** Anthropic clients send `x-api-key`, the others a bearer token. */
const tokenOf = ({ headers }: IncomingMessage) =>
  headers['x-api-key'] ?? headers.authorization?.replace(/^Bearer /, '')

async function parseRequest(req: IncomingMessage): Promise<ModelRequest> {
  const chunks: Buffer[] = []
  let bytes = 0
  let body: unknown
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    const data = Buffer.from(chunk)
    bytes += data.length
    if (bytes > 32 * 1024 * 1024) break
    chunks.push(data)
  }
  if (bytes <= 32 * 1024 * 1024) {
    try {
      body = JSON.parse(Buffer.concat(chunks).toString('utf8'))
    } catch {
      /* gate audits invalid JSON */
    }
  }
  return {
    method: req.method ?? '',
    path: req.url ?? '',
    token: tokenOf(req),
    beta: req.headers['anthropic-beta'],
    body,
    bytes,
  }
}

export async function listenModelSocket(
  path: string,
  dispatch: (request: ModelRequest, signal: AbortSignal) => Promise<Response>,
) {
  const server = createServer(async (req, res) => {
    const abort = new AbortController()
    res.once('close', () => abort.abort())
    try {
      const response = await dispatch(await parseRequest(req), abort.signal)
      res.writeHead(response.status, {
        'content-type': response.headers.get('content-type') ?? 'application/json',
        connection: 'close',
      })
      if (response.body) await pipeline(response.body, res)
      else res.end()
    } catch {
      if (res.headersSent) res.destroy()
      else {
        res.writeHead(502)
        res.end()
      }
    }
  })
  server.listen(path)
  await once(server, 'listening')
  return () =>
    new Promise<void>((resolve, reject) => {
      server.close(err => (err ? reject(err) : resolve()))
      server.closeAllConnections()
    })
}
