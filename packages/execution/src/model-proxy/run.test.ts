import { mkdtemp, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { request } from 'node:http'
import Database from 'better-sqlite3'
import { expect, it, vi } from 'vitest'
import { createModelProxy } from './run.js'

export function callSocket(socketPath: string, token: string, model: string) {
  return new Promise<number>((resolve, reject) => {
    const req = request(
      {
        socketPath,
        path: '/v1/messages?beta=true',
        method: 'POST',
        headers: { 'x-api-key': token },
      },
      res => {
        res.resume().on('end', () => resolve(res.statusCode!))
      },
    )
    req.on('error', reject).end(JSON.stringify({ model, stream: true }))
  })
}

it('mounts a per-run socket, rejects another lease and closes the socket on revocation', async () => {
  const db = new Database(':memory:')
  const root = await mkdtemp(join(tmpdir(), 'm-'))
  const transport = vi.fn(async () => new Response('data'))
  const proxy = createModelProxy({
    db,
    socketRoot: root,
    model: 'claude',
    apiKey: 'service-key',
    ttlMs: 10000,
    transport,
  })
  const first = await proxy.open()
  const second = await proxy.open()
  try {
    first.activate('j', { id: 'r', generation: 1 })
    second.activate('j', { id: 'r', generation: 2 })
    expect((await stat(first.socket.hostPath)).isSocket()).toBe(true)
    expect(await callSocket(first.socket.hostPath, first.token, 'claude')).toBe(200)
    expect(await callSocket(second.socket.hostPath, first.token, 'claude')).toBe(403)
    expect(transport).toHaveBeenCalledTimes(1)
    expect(
      db.prepare('SELECT job,run,generation,outcome FROM model_proxy_audit ORDER BY id').all(),
    ).toEqual([
      { job: 'j', run: 'r', generation: 1, outcome: 'forward' },
      { job: 'j', run: 'r', generation: 2, outcome: 'rejected-capability' },
    ])
    await first.close()
    await expect(callSocket(first.socket.hostPath, first.token, 'claude')).rejects.toThrow()
  } finally {
    await Promise.all([first.close(), second.close()])
    db.close()
    await rm(root, { recursive: true, force: true })
  }
})
