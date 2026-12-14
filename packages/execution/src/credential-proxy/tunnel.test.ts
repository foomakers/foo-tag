import { describe, it, expect } from 'vitest'
import { EventEmitter } from 'node:events'
import { cloudflaredLauncher, parseCloudflaredUrl, TunnelDroppedError } from './tunnel.js'

function fakeChild() {
  const stderr = new EventEmitter()
  const child = new EventEmitter() as EventEmitter & {
    stderr: EventEmitter
    kill: () => boolean
    killed: boolean
  }
  child.stderr = stderr
  child.killed = false
  child.kill = () => ((child.killed = true), true)
  return child
}

describe('cloudflaredLauncher', () => {
  it('parses the public URL from cloudflared output', () => {
    expect(parseCloudflaredUrl('| https://abc-def.trycloudflare.com |')).toBe(
      'https://abc-def.trycloudflare.com',
    )
    expect(parseCloudflaredUrl('nothing')).toBeUndefined()
  })

  it('launches against the local origin, appends the path, reports exit as a drop', async () => {
    const child = fakeChild()
    let args: string[] = []
    const launch = cloudflaredLauncher({
      spawn: (_c, a) => ((args = a), child as never),
    })
    const p = launch('http://127.0.0.1:4000/mcp')
    child.stderr.emit('data', 'INF https://abc.trycloudflare.com ok')
    const t = await p
    expect(args).toEqual(['tunnel', '--url', 'http://127.0.0.1:4000'])
    expect(t.url).toBe('https://abc.trycloudflare.com/mcp')
    const seen: Error[] = []
    t.onExit(e => seen.push(e))
    child.emit('exit')
    expect(seen).toHaveLength(1)
    await t.stop()
    expect(child.killed).toBe(true)
  })

  it('fails when cloudflared dies or never publishes a URL', async () => {
    const dead = fakeChild()
    const p1 = cloudflaredLauncher({ spawn: () => dead as never })('http://127.0.0.1:1/mcp')
    dead.emit('error', new Error('ENOENT'))
    await expect(p1).rejects.toBeInstanceOf(TunnelDroppedError)
    const slow = fakeChild()
    await expect(
      cloudflaredLauncher({ spawn: () => slow as never, startTimeoutMs: 5 })(
        'http://127.0.0.1:1/mcp',
      ),
    ).rejects.toThrow(/in time/)
    expect(slow.killed).toBe(true)
  })
})
