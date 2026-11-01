import type { SandboxConfig, SandboxProviderName } from '@learnn/shared'
import type { SandboxProvider } from './sandbox-provider.js'

/** Constructs a provider instance. Registered per provider name in the factory. */
export type SandboxProviderFactory = () => SandboxProvider

/** A factory registry keyed by provider name. Unregistered names fail closed. */
export type ProviderFactories = Partial<Record<SandboxProviderName, SandboxProviderFactory>>

/** Raised when the resolved provider cannot be constructed; no job starts. */
export class ProviderConstructionError extends Error {
  constructor(
    readonly provider: SandboxProviderName,
    readonly reason?: unknown,
  ) {
    super(
      reason === undefined
        ? `no provider registered for "${provider}"`
        : `failed to construct provider "${provider}": ${String(reason)}`,
    )
    this.name = 'ProviderConstructionError'
  }
}

/**
 * Resolve the effective provider NAME for a channel: a per-channel override wins
 * over the global value; a channel without an override uses the global value
 * (AC-2). Pure — no construction, no side effects.
 */
export function resolveProviderName(
  config: SandboxConfig,
  channelId?: string,
): SandboxProviderName {
  if (channelId !== undefined) {
    const override = config.channelOverrides[channelId]
    if (override !== undefined) return override
  }
  return config.provider
}

/** Resolves and instantiates the configured provider for a channel (AC-1). */
export interface ProviderResolver {
  /** The provider name that applies to this channel, without constructing it. */
  nameFor(channelId?: string): SandboxProviderName
  /** Construct the provider for this channel; throws if it cannot be built. */
  resolve(channelId?: string): SandboxProvider
}

/**
 * Build a resolver over a validated config and a factory registry. Resolution
 * follows channel > global precedence; construction of an unregistered or
 * failing provider raises `ProviderConstructionError` so the caller can fail
 * closed and not start the job.
 */
export function createProviderResolver(
  config: SandboxConfig,
  factories: ProviderFactories,
): ProviderResolver {
  return {
    nameFor(channelId?: string): SandboxProviderName {
      return resolveProviderName(config, channelId)
    },
    resolve(channelId?: string): SandboxProvider {
      const name = resolveProviderName(config, channelId)
      const factory = factories[name]
      if (factory === undefined) throw new ProviderConstructionError(name)
      try {
        return factory()
      } catch (reason) {
        throw new ProviderConstructionError(name, reason)
      }
    },
  }
}
