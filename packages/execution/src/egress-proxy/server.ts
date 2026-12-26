import { once } from 'node:events'
import {
  createServer,
  request,
  STATUS_CODES,
  type IncomingHttpHeaders,
  type IncomingMessage,
  type ServerResponse,
} from 'node:http'
import type { Socket } from 'node:net'
import { pipeline } from 'node:stream/promises'

export interface EgressTarget {
  readonly host: string
  readonly port: number
}

export interface EgressHandlers {
  /** The address to connect to; `undefined` refuses (403), a rejection is a failure (502). */
  admit(target: EgressTarget): Promise<string | undefined>
  dial(address: string, port: number): Socket
}

const MAX_CONNECTIONS = 256
const HOP_BY_HOP = ['connection', 'keep-alive', 'te', 'trailer', 'transfer-encoding', 'upgrade']

/** The socket's `close` drives the cleanup; an `error` without a listener would end the service. */
const ignore = () => {}

function parseTarget(authority: string): EgressTarget | undefined {
  const [, ipv6, name, digits] = /^(?:\[([\da-f:.]+)\]|([\w.-]+)):(\d{1,5})$/i.exec(authority) ?? []
  const host = (ipv6 ?? name ?? '').toLowerCase()
  const port = Number(digits)
  return host && host.length <= 253 && port > 0 && port <= 65535 ? { host, port } : undefined
}

/** `content-length` always stays: without it a body would reach the destination unframed. */
function endToEnd(headers: IncomingHttpHeaders): IncomingHttpHeaders {
  const named = (headers.connection ?? '').toLowerCase().split(/[\s,]+/)
  const dropped = (name: string) =>
    HOP_BY_HOP.includes(name) || name.startsWith('proxy-') || named.includes(name)
  return Object.fromEntries(
    Object.entries(headers).filter(([name]) => name === 'content-length' || !dropped(name)),
  )
}

/** A connection to the admitted address that ends with the client's, or the status to refuse with. */
async function reach(
  target: EgressTarget | undefined,
  client: Socket,
  { admit, dial }: EgressHandlers,
): Promise<Socket | number> {
  if (!target) return 400
  try {
    const address = await admit(target)
    if (address === undefined) return 403
    // The client left, or the proxy stopped, during the decision.
    if (client.destroyed) return 502
    const upstream = dial(address, target.port)
    upstream.on('error', ignore)
    client.once('close', () => upstream.destroy())
    await new Promise<void>((resolve, reject) => {
      upstream.once('connect', resolve)
      // Also when the client leaves first: an unsettled request would keep its slot.
      upstream.once('close', () => reject(new Error('not connected')))
    })
    return upstream
  } catch {
    return 502
  }
}

async function tunnel(req: IncomingMessage, head: Buffer, handlers: EgressHandlers) {
  const client = req.socket
  const upstream = await reach(parseTarget(req.url ?? ''), client, handlers)
  if (typeof upstream === 'number') {
    client.write(
      `HTTP/1.1 ${upstream} ${STATUS_CODES[upstream]}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`,
    )
    client.destroySoon()
    return
  }
  upstream.once('close', () => client.destroySoon())
  client.write('HTTP/1.1 200 Connection Established\r\n\r\n')
  upstream.write(head)
  client.pipe(upstream)
  upstream.pipe(client)
}

function exchange(req: IncomingMessage, url: URL, upstream: Socket) {
  const coding = req.headers['transfer-encoding']
  return new Promise<IncomingMessage>((resolve, reject) => {
    const out = request({
      createConnection: () => upstream,
      method: req.method,
      path: url.pathname + url.search,
      headers: {
        ...endToEnd(req.headers),
        host: url.host,
        ...(coding && { 'transfer-encoding': coding }),
      },
    })
    out.on('response', resolve)
    out.on('error', reject)
    // An unasked upgrade closes the request with neither a response nor an error.
    out.on('close', () => reject(new Error('no response')))
    req.pipe(out)
  })
}

async function forward(req: IncomingMessage, res: ServerResponse, handlers: EgressHandlers) {
  const refuse = (status: number) => res.writeHead(status, { connection: 'close' }).end()
  const url = URL.parse(req.url ?? '')
  if (url?.protocol !== 'http:') return void refuse(400)
  const target = parseTarget(`${url.hostname}:${url.port || 80}`)
  const upstream = await reach(target, req.socket, handlers)
  if (typeof upstream === 'number') return void refuse(upstream)
  try {
    const answer = await exchange(req, url, upstream)
    res.writeHead(answer.statusCode ?? 502, { ...endToEnd(answer.headers), connection: 'close' })
    await pipeline(answer, res)
  } catch {
    if (res.headersSent) res.destroy()
    else refuse(502)
  }
}

export async function listenEgressSocket(
  path: string,
  handlers: EgressHandlers,
  clients = new Set<Socket>(),
) {
  /** A connection keeps its slot until it is closed and its request is settled. */
  const handling = new WeakMap<Socket, Promise<void>>()
  /** One request per connection: pipelined ones would escape the limit. */
  const serve = ({ socket }: IncomingMessage, handle: () => Promise<void>) => {
    if (handling.has(socket)) socket.destroy()
    else handling.set(socket, handle())
  }
  const server = createServer((req, res) => {
    req.on('error', ignore)
    res.on('error', ignore)
    serve(req, () => forward(req, res, handlers))
  })
  server.on('error', ignore)
  server.on('connection', (client: Socket) => {
    client.on('error', ignore)
    if (clients.size >= MAX_CONNECTIONS) return void client.destroy()
    clients.add(client)
    const release = async () => {
      await handling.get(client)
      clients.delete(client)
    }
    client.once('close', () => void release())
  })
  server.on('connect', (req, _, head) => serve(req, () => tunnel(req, head, handlers)))
  server.listen(path)
  await once(server, 'listening')
  return () =>
    new Promise<void>((resolve, reject) => {
      server.close(err => (err ? reject(err) : resolve()))
      // The server no longer tracks a connection turned into a tunnel.
      for (const client of clients) client.destroy()
    })
}
