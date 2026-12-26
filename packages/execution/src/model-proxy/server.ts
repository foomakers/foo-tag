import { createServer, type IncomingMessage } from 'node:http'
import { once } from 'node:events'
import { chmod, mkdtemp, rm } from 'node:fs/promises'
import { join } from 'node:path'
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

/** A socket in its own private directory; `close` removes both and keeps its first outcome. */
export async function openSocketLease(
  socketRoot: string,
  prefix: string,
  listen: (path: string) => Promise<() => Promise<void>>,
) {
  const dir = await mkdtemp(join(socketRoot, prefix))
  const hostPath = join(dir, 's')
  let closing: Promise<void> | undefined
  let stop: (() => Promise<void>) | undefined
  const close = () =>
    (closing ??= (async () => {
      try {
        await stop?.()
      } finally {
        await rm(dir, { recursive: true, force: true })
      }
    })())
  try {
    stop = await listen(hostPath)
    // A private host directory encloses the inode mounted for container uid 10001.
    await chmod(hostPath, 0o666)
  } catch (error) {
    await close()
    throw error
  }
  return { hostPath, close }
}

export interface ProxySocket {
  readonly hostPath: string
  readonly containerPath: string
}

type Dispatch = Parameters<typeof listenModelSocket>[1]

/** A container mounts the socket inode once. Only the current run may serve it. */
export function socketChannels(root: string, prefix: string, containerPath: string) {
  const channels = new Map<string, Awaited<ReturnType<typeof create>>>()

  async function create() {
    let gate: Dispatch | undefined
    const { hostPath, close } = await openSocketLease(root, prefix, path =>
      listenModelSocket(path, (request, signal) =>
        gate ? gate(request, signal) : Promise.resolve(new Response(null, { status: 403 })),
      ),
    )
    const channel = {
      socket: { hostPath, containerPath },
      serve(next: Dispatch) {
        gate = next
      },
      async close(keepSocket = false) {
        gate = undefined
        if (keepSocket) return
        channels.delete(hostPath)
        await close()
      },
    }
    channels.set(hostPath, channel)
    return channel
  }

  return async (socket?: ProxySocket) => {
    if (!socket) return create()
    const channel = channels.get(socket.hostPath)
    if (!channel) throw new Error('proxy socket is closed')
    return channel
  }
}
