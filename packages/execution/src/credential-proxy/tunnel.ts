import { spawn as nodeSpawn } from 'node:child_process'

/** A launched tunnel process: public URL, drop notification, stop. */
export interface LaunchedTunnel {
  readonly url: string
  /** Register a callback fired once if the tunnel dies on its own. */
  onExit(cb: (error: Error) => void): void
  stop(): Promise<void>
}

/** Starts a tunnel exposing `localUrl` publicly. */
export type TunnelLauncher = (localUrl: string) => Promise<LaunchedTunnel>

export class TunnelDroppedError extends Error {
  constructor(reason: string) {
    super(`tunnel dropped: ${reason}`)
    this.name = 'TunnelDroppedError'
  }
}

export interface Tunnel {
  /** Public base URL of the exposed MCP endpoint. */
  readonly url: string
  /** Set once the tunnel drops; callers fail the tool call cleanly on it. */
  readonly dropped: TunnelDroppedError | undefined
  /** Throws `TunnelDroppedError` if the tunnel is gone — never a silent fallback. */
  assertUp(): void
  close(): Promise<void>
}

/** Open a tunnel for the session; lifecycle (close) is tied to the session end. */
export async function openTunnel(
  launch: TunnelLauncher,
  localUrl: string,
  onDrop?: (error: TunnelDroppedError) => void,
): Promise<Tunnel> {
  const launched = await launch(localUrl)
  let dropped: TunnelDroppedError | undefined
  let closing = false
  launched.onExit(e => {
    if (closing || dropped !== undefined) return
    dropped = new TunnelDroppedError(e.message)
    onDrop?.(dropped)
  })
  return {
    url: launched.url,
    get dropped() {
      return dropped
    },
    assertUp() {
      if (dropped !== undefined) throw dropped
    },
    async close() {
      closing = true
      await launched.stop()
    },
  }
}

const TRYCLOUDFLARE = /https:\/\/[a-z0-9-]+\.trycloudflare\.com/

/** Extract the public URL cloudflared prints on stderr, if present. */
export const parseCloudflaredUrl = (line: string): string | undefined =>
  TRYCLOUDFLARE.exec(line)?.[0]

interface ChildLike {
  stderr: { on(event: 'data', cb: (chunk: Buffer | string) => void): void } | null
  on(event: 'exit' | 'error', cb: (arg?: unknown) => void): void
  kill(): boolean
}
type SpawnLike = (cmd: string, args: string[]) => ChildLike

/** cloudflared quick tunnel (free); the public hop is authenticated by the capability token. */
export function cloudflaredLauncher(
  opts: { spawn?: SpawnLike; startTimeoutMs?: number } = {},
): TunnelLauncher {
  const spawn = opts.spawn ?? ((c, a) => nodeSpawn(c, a) as unknown as ChildLike)
  const timeoutMs = opts.startTimeoutMs ?? 30_000
  return localUrl =>
    new Promise<LaunchedTunnel>((resolve, reject) => {
      const origin = new URL(localUrl).origin
      const child = spawn('cloudflared', ['tunnel', '--url', origin])
      let up = false
      const exitCbs: Array<(e: Error) => void> = []
      const timer = setTimeout(() => {
        child.kill()
        reject(new TunnelDroppedError('cloudflared did not publish a URL in time'))
      }, timeoutMs)
      child.stderr?.on('data', chunk => {
        const found = parseCloudflaredUrl(String(chunk))
        if (found === undefined || up) return
        up = true
        clearTimeout(timer)
        const path = new URL(localUrl).pathname
        resolve({
          url: `${found}${path}`,
          onExit: cb => exitCbs.push(cb),
          stop: async () => {
            child.kill()
          },
        })
      })
      const died = (arg: unknown): void => {
        const error = new Error(arg instanceof Error ? arg.message : 'cloudflared exited')
        if (!up) {
          clearTimeout(timer)
          reject(new TunnelDroppedError(error.message))
          return
        }
        exitCbs.forEach(cb => cb(error))
      }
      child.on('exit', died)
      child.on('error', died)
    })
}
