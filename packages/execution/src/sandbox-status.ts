import type { SandboxConfig, SandboxProviderName } from '@learnn/shared'

/** The effective sandbox-provider picture shown by `status` (AC-4). */
export interface SandboxProviderStatus {
  /** Global provider in effect when no channel override applies. */
  readonly global: SandboxProviderName
  /** Per-channel overrides, if any. */
  readonly overrides: ReadonlyArray<{
    readonly channelId: string
    readonly provider: SandboxProviderName
  }>
}

/**
 * Derive the sandbox-provider status from the resolved config (never raw env).
 * Overrides are sorted by channel id for a stable, human-readable `status`.
 */
export function sandboxProviderStatus(config: SandboxConfig): SandboxProviderStatus {
  const overrides = Object.entries(config.channelOverrides)
    .map(([channelId, provider]) => ({ channelId, provider }))
    .sort((a, b) => a.channelId.localeCompare(b.channelId))
  return { global: config.provider, overrides }
}

/** Render the sandbox-provider status as `status`-ready lines (AC-4). */
export function formatSandboxProviderStatus(config: SandboxConfig): string {
  const status = sandboxProviderStatus(config)
  const lines = [`sandbox provider: ${status.global}`]
  if (status.overrides.length > 0) {
    lines.push('channel overrides:')
    for (const { channelId, provider } of status.overrides) {
      lines.push(`  ${channelId} → ${provider}`)
    }
  }
  return lines.join('\n')
}
