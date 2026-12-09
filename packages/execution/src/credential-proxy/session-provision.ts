import type { CapabilityAuthority } from './capability.js'
import { openTunnel, type TunnelLauncher } from './tunnel.js'

/** What a session receives: the proxy endpoint and its capability token — nothing else. */
export interface ProxyAccess {
  readonly mcp: { readonly url: string; readonly token: string }
  /** Kill the capability (session ended). */
  revoke(): void
  /** Register a callback fired if the tunnel drops mid-session. */
  onDrop?(cb: (error: Error) => void): void
}

export interface ProvisionDeps {
  readonly authority: CapabilityAuthority
  /** Public (tunnel) MCP endpoint URL, or the local URL to expose when `launchTunnel` is set. */
  readonly endpointUrl: () => string
  /** When present the provisioner opens a tunnel per session and closes it on revoke. */
  readonly launchTunnel?: TunnelLauncher
  readonly ttlMs: number
  /** Ids for the capability's job/run binding. */
  readonly newId: () => string
}

/** Builds the per-job provisioner used when a `managed-agents` session opens. */
export function createProxyProvisioner<D extends ProvisionDeps>(
  deps: D,
): () => D extends { readonly launchTunnel: TunnelLauncher } ? Promise<ProxyAccess> : ProxyAccess {
  type R = ReturnType<ReturnType<typeof createProxyProvisioner<D>>>
  const launch = deps.launchTunnel
  return (() => {
    const bound = { jobId: deps.newId(), runId: deps.newId(), generation: 1 }
    const token = deps.authority.issue({ ...bound, ttlMs: deps.ttlMs })
    if (launch === undefined) {
      return {
        mcp: { url: deps.endpointUrl(), token },
        revoke: () => deps.authority.revoke(bound),
      }
    }
    return provisionWithTunnel(deps, launch, bound, token)
  }) as () => R
}

async function provisionWithTunnel(
  deps: ProvisionDeps,
  launch: TunnelLauncher,
  bound: { jobId: string; runId: string; generation: number },
  token: string,
): Promise<ProxyAccess> {
  let listener: ((error: Error) => void) | undefined
  let early: Error | undefined
  const onDrop = (error: Error): void => {
    if (listener === undefined) early ??= error
    else listener(error)
  }
  let tunnel
  try {
    tunnel = await openTunnel(launch, deps.endpointUrl(), onDrop)
  } catch (error) {
    deps.authority.revoke(bound)
    throw error
  }
  return {
    mcp: { url: tunnel.url, token },
    revoke: () => {
      deps.authority.revoke(bound)
      void tunnel.close().catch(() => undefined)
    },
    onDrop: cb => {
      listener = cb
      if (early !== undefined) cb(early)
    },
  }
}

/** Throws if any real secret value appears anywhere in the session config. */
export function assertNoKey(config: unknown, secrets: readonly string[]): void {
  const text = JSON.stringify(config)
  for (const s of secrets) {
    if (s.length > 0 && text.includes(s)) throw new Error('company key found in session config')
  }
}
