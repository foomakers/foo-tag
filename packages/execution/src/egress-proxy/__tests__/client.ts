import { once } from 'node:events'
import { createServer, request, type IncomingMessage, type OutgoingHttpHeaders } from 'node:http'
import { connect, type AddressInfo, type Socket } from 'node:net'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { onTestFinished } from 'vitest'

export async function temporaryRoot() {
  const root = await mkdtemp(join(tmpdir(), 'eg-'))
  onTestFinished(() => rm(root, { recursive: true, force: true }))
  return root
}

async function text(stream: AsyncIterable<unknown>) {
  let all = ''
  for await (const chunk of stream) all += String(chunk)
  return all
}

/** One HTTP request through the proxy socket; `path` is the request target as sent. */
export async function send(
  socketPath: string,
  path: string,
  options: { method?: string; headers?: OutgoingHttpHeaders; body?: string } = {},
) {
  const { method = 'GET', headers = {}, body } = options
  const req = request({ socketPath, path, method, headers: { host: 'proxy', ...headers } })
  req.end(body)
  const [res] = (await once(req, 'response')) as [IncomingMessage]
  return { status: res.statusCode, headers: res.headers, body: await text(res) }
}

/** A CONNECT through the proxy socket; `head` is sent with it, before any answer. */
export async function tunnel(socketPath: string, target: string, head = '') {
  const socket = connect(socketPath)
  onTestFinished(() => void socket.destroy())
  socket.on('error', () => {})
  socket.write(`CONNECT ${target} HTTP/1.1\r\nHost: ${target}\r\n\r\n${head}`)
  let answer = ''
  while (!answer.includes('\r\n\r\n')) {
    const chunk = await new Promise<Buffer | undefined>(done => {
      socket.once('data', done)
      socket.once('close', () => done(undefined))
    })
    if (!chunk) break
    socket.pause()
    answer += String(chunk)
  }
  const status = Number(answer.split(' ')[1])
  return { status, rest: answer.slice(answer.indexOf('\r\n\r\n') + 4), socket }
}

/** The destination every dial reaches, whatever its address; it records what it got. */
export async function destination() {
  const requests: { method?: string; url?: string; headers: object; body: string }[] = []
  const server = createServer(async (req, res) => {
    const { method, url, headers } = req
    requests.push({
      ...(method && { method }),
      ...(url && { url }),
      headers,
      body: await text(req),
    })
    res.writeHead(201, { 'x-from': 'destination' }).end(`answer to ${url}`)
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  onTestFinished(() => {
    server.close()
    server.closeAllConnections()
  })
  const dialled: [string, number][] = []
  const sockets: Socket[] = []
  const dial = (address: string, port: number) => {
    dialled.push([address, port])
    const socket = connect((server.address() as AddressInfo).port, '127.0.0.1')
    sockets.push(socket)
    return socket
  }
  return { requests, dialled, sockets, dial }
}
