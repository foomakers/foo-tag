import type { CapabilityAuthority } from './capability.js'

/** What a session receives: the proxy endpoint and its capability token — nothing else. */
export interface ProxyAccess {
  readonly mcp: { readonly url: string; readonly token: string }
  /** Kill the capability (session ended). */
  revoke(): void
}

export interface ProvisionDeps {
  readonly authority: CapabilityAuthority
  /** Public (tunnel) MCP endpoint URL. */
  readonly endpointUrl: () => string
  readonly ttlMs: number
  /** Ids for the capability's job/run binding. */
  readonly newId: () => string
}

/** Builds the per-job provisioner used when a `managed-agents` session opens. */
export function createProxyProvisioner(deps: ProvisionDeps): () => ProxyAccess {
  return () => {
    const bound = { jobId: deps.newId(), runId: deps.newId(), generation: 1 }
    const token = deps.authority.issue({ ...bound, ttlMs: deps.ttlMs })
    return {
      mcp: { url: deps.endpointUrl(), token },
      revoke: () => deps.authority.revoke(bound),
    }
  }
}

/** Throws if any real secret value appears anywhere in the session config. */
export function assertNoKey(config: unknown, secrets: readonly string[]): void {
  const text = JSON.stringify(config)
  for (const s of secrets) {
    if (s.length > 0 && text.includes(s)) throw new Error('company key found in session config')
  }
}
