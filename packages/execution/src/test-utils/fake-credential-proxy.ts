import type { LaunchedTunnel, TunnelLauncher } from '../credential-proxy/tunnel.js'
import type { Upstream } from '../credential-proxy/pipeline.js'

/** Fake company tool: records every call with the injected key; can be made to fail. */
export class FakeUpstream implements Upstream {
  readonly calls: Array<{ connector: string; operation: string; args: unknown; key: string }> = []
  failWith: Error | undefined
  async call(connector: string, operation: string, args: unknown, key: string): Promise<unknown> {
    if (this.failWith !== undefined) throw this.failWith
    this.calls.push({ connector, operation, args, key })
    return { done: operation }
  }
}

/** Fake tunnel: `launcher` yields a stable URL; `drop()` simulates the tunnel dying. */
export class FakeTunnel {
  readonly launched: string[] = []
  stopped = false
  private cbs: Array<(e: Error) => void> = []
  readonly launcher: TunnelLauncher = async (localUrl): Promise<LaunchedTunnel> => {
    this.launched.push(localUrl)
    return {
      url: 'https://fake-tunnel.example/mcp',
      onExit: cb => this.cbs.push(cb),
      stop: async () => {
        this.stopped = true
      },
    }
  }
  drop(reason = 'connection lost'): void {
    this.cbs.forEach(cb => cb(new Error(reason)))
  }
}
