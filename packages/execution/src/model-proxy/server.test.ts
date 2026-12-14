import { request } from 'node:http'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import { listenModelSocket } from './server.js'

it('dispatches the parsed pi request on the bound Unix socket', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'mp-'))
  const path = join(dir, 's')
  const handler = vi.fn(
    async () => new Response('stream', { headers: { 'content-type': 'text/event-stream' } }),
  )
  const close = await listenModelSocket(path, handler)
  try {
    const data = '{"model":"claude","stream":true}'
    const result = await new Promise<string>((resolve, reject) => {
      const req = request(
        {
          socketPath: path,
          path: '/v1/messages?beta=true',
          method: 'POST',
          headers: { 'x-api-key': 'cap' },
        },
        res => {
          let text = ''
          res
            .on('data', chunk => {
              text += chunk
            })
            .on('end', () => resolve(text))
            .on('error', reject)
        },
      )
      req.on('error', reject).end(data)
    })
    expect(result).toBe('stream')
    expect(handler).toHaveBeenCalledWith(
      expect.objectContaining({
        token: 'cap',
        path: '/v1/messages?beta=true',
        method: 'POST',
        body: { model: 'claude', stream: true },
        bytes: Buffer.byteLength(data),
      }),
      expect.any(AbortSignal),
    )
  } finally {
    await close()
    await rm(dir, { recursive: true, force: true })
  }
})
