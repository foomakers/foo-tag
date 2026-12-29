import { once } from 'node:events'
import { connect } from 'node:net'
import { join } from 'node:path'
import { describe, expect, it, onTestFinished, vi } from 'vitest'
import { destination, send, temporaryRoot, tunnel } from './__tests__/client.js'
import { listenEgressSocket, type EgressHandlers } from './server.js'

const ADDRESS = '140.82.121.4'
const GET = 'GET / HTTP/1.1\r\nHost: example.com\r\nConnection: close\r\n\r\n'

/** A proxy that admits everything to one address unless told otherwise. */
async function wire(over: Partial<EgressHandlers> = {}) {
  const upstream = await destination()
  const asked: { host: string; port: number }[] = []
  const path = join(await temporaryRoot(), 's')
  const stop = await listenEgressSocket(path, {
    admit: async target => {
      asked.push(target)
      return ADDRESS
    },
    dial: upstream.dial,
    ...over,
  })
  onTestFinished(() => stop().catch(() => {}))
  return { ...upstream, asked, path, stop }
}

async function read(socket: NodeJS.ReadableStream) {
  let all = ''
  for await (const chunk of socket) all += String(chunk)
  return all
}

describe('CONNECT', () => {
  it('tunnels both ways to the admitted address', async () => {
    const { path, asked, dialled, requests } = await wire()
    const { status, socket } = await tunnel(path, 'Example.com:443')
    expect(status).toBe(200)
    socket.write(GET)
    expect(await read(socket)).toContain('answer to /')
    expect(asked).toEqual([{ host: 'example.com', port: 443 }])
    expect(dialled).toEqual([[ADDRESS, 443]])
    expect(requests).toHaveLength(1)
  })

  it('forwards what the client sent before the answer', async () => {
    const { path } = await wire()
    const { status, rest, socket } = await tunnel(path, 'example.com:80', GET)
    expect(status).toBe(200)
    expect(rest + (await read(socket))).toContain('answer to /')
  })

  it('takes an IPv6 address without its brackets', async () => {
    const { path, asked } = await wire()
    await tunnel(path, '[2606:4700::1111]:443')
    expect(asked).toEqual([{ host: '2606:4700::1111', port: 443 }])
  })
})

describe('HTTP', () => {
  it('forwards a request and streams its answer', async () => {
    const { path, asked, dialled, requests } = await wire()
    const answer = await send(path, 'http://example.com/a?b=c', { method: 'POST', body: 'hello' })
    expect(answer).toMatchObject({ status: 201, body: 'answer to /a?b=c' })
    expect(answer.headers['x-from']).toBe('destination')
    expect(asked).toEqual([{ host: 'example.com', port: 80 }])
    expect(dialled).toEqual([[ADDRESS, 80]])
    expect(requests).toMatchObject([{ method: 'POST', url: '/a?b=c', body: 'hello' }])
  })

  it('names the admitted host to the destination, whatever Host the client sent', async () => {
    const { path, requests } = await wire()
    const headers = {
      host: 'evil.com',
      accept: 'text/plain',
      'proxy-authorization': 'Basic eA==',
      'proxy-connection': 'keep-alive',
    }
    await send(path, 'http://example.com:80/', { headers })
    expect(requests[0]?.headers).toMatchObject({ host: 'example.com', accept: 'text/plain' })
    expect(Object.keys(requests[0]!.headers).filter(name => name.startsWith('proxy-'))).toEqual([])
  })
})

describe('refusals', () => {
  it('answers 403 and dials nothing', async () => {
    const { path, dialled } = await wire({ admit: async () => undefined })
    expect((await tunnel(path, 'example.com:443')).status).toBe(403)
    expect((await send(path, 'http://example.com/')).status).toBe(403)
    expect(dialled).toEqual([])
  })

  it('answers 502 when the decision or the connection fails', async () => {
    const undecided = await wire({ admit: () => Promise.reject(new Error('dns')) })
    const unreachable = await wire({ dial: () => connect('/nowhere/at/all') })
    for (const { path } of [undecided, unreachable]) {
      expect((await tunnel(path, 'example.com:443')).status).toBe(502)
      expect((await send(path, 'http://example.com/')).status).toBe(502)
    }
    expect(undecided.dialled).toEqual([])
  })

  it.each(['/a', 'https://example.com/', 'ftp://example.com/', `http://${'a.'.repeat(130)}com/`])(
    'answers 400 to the request target %s, asking nothing',
    async target => {
      const { path, asked } = await wire()
      expect((await send(path, target)).status).toBe(400)
      expect(asked).toEqual([])
    },
  )

  it.each([
    'example.com',
    'example.com:0',
    'example.com:99999',
    ':443',
    `${'a.'.repeat(130)}com:443`,
  ])('answers 400 to CONNECT %s, asking nothing', async target => {
    const { path, asked } = await wire()
    expect((await tunnel(path, target)).status).toBe(400)
    expect(asked).toEqual([])
  })
})

describe('lifetime', () => {
  it('stop ends the open tunnels and their connections', async () => {
    const { path, sockets, stop } = await wire()
    const { socket } = await tunnel(path, 'example.com:443')
    const closed = [once(socket.resume(), 'close'), once(sockets[0]!, 'close')]
    await stop()
    await Promise.all(closed)
    await expect(send(path, 'http://example.com/')).rejects.toThrow()
  })

  it('ends the connection when the client leaves', async () => {
    const { path, sockets } = await wire()
    const { socket } = await tunnel(path, 'example.com:443')
    const closed = once(sockets[0]!, 'close')
    socket.destroy()
    await closed
  })

  it('serves at most 256 connections at once', async () => {
    const { path } = await wire()
    let refused = 0
    const clients = Array.from({ length: 260 }, () => connect(path))
    onTestFinished(() => clients.forEach(c => c.destroy()))
    await new Promise<void>(done => {
      for (const client of clients)
        client
          .on('error', () => {})
          .resume()
          .on('close', () => ++refused === 4 && done())
    })
    expect(refused).toBe(4)
  })

  it.each([
    ['CONNECT', 'CONNECT example.com:443'],
    ['GET', 'GET http://example.com/'],
  ])('counts a %s until it is decided, even when its client left', async (_, line) => {
    let deciding = 0
    const { path } = await wire({
      admit: () => {
        deciding++
        return new Promise(() => {})
      },
    })
    let refused = 0
    for (const settled of [100, 200, 300]) {
      const clients = Array.from({ length: 100 }, () => {
        const client = connect(path)
        client.on('error', () => {}).resume()
        client.write(`${line} HTTP/1.1\r\nHost: example.com\r\n\r\n`)
        return client.once('close', () => refused++)
      })
      await vi.waitFor(() => expect(deciding + refused).toBe(settled), 10_000)
      for (const client of clients) client.removeAllListeners('close').destroy()
    }
    expect(deciding).toBe(256)
  })
})
