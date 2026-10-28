// Provider-dependent host prerequisites (owner clarification 2026-10-28):
// - managed-agents: env file + credential-proxy tunnel reachable (#55)
// - docker-pi: env file + Docker runtime running
// Secrets never leave the host: the env file is only checked for presence, never read here.

import type { PrereqProbes, PrereqResult, Provider } from './types.js'
import { PROVIDERS } from './types.js'

/** Validate and narrow a raw provider string; unknown values fail closed with a clear message. */
export function resolveProvider(raw: string | undefined): Provider {
  const value = (raw ?? 'managed-agents').trim()
  if ((PROVIDERS as readonly string[]).includes(value)) return value as Provider
  throw new Error(`unknown sandbox.provider "${value}"; expected one of: ${PROVIDERS.join(', ')}`)
}

export function checkPrereqs(provider: Provider, probes: PrereqProbes): PrereqResult {
  const missing: string[] = []
  if (!probes.envFilePresent()) missing.push('host-local env file (.env)')
  if (provider === 'docker-pi' && !probes.dockerRunning()) missing.push('Docker runtime')
  if (provider === 'managed-agents' && !probes.credentialProxyTunnelReachable())
    missing.push('credential-proxy tunnel (#55)')
  return { ok: missing.length === 0, provider, missing }
}
