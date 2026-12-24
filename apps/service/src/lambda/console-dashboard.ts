import { readDashboard } from '@learnn/collaboration'
import { resolveProviderName } from '@learnn/execution'
import {
  clientProbes,
  loadSandboxConfig,
  providerAccess,
  providerIds,
  type Dashboard,
  type Logger,
} from '@learnn/shared'
import type { Bootstrapped } from './bootstrap.js'

/** The sandbox only names a column here: a config the runs would refuse leaves it out. */
function sandboxNames(env: Bootstrapped['env']) {
  try {
    const sandbox = loadSandboxConfig(env)
    return (channelId: string) => resolveProviderName(sandbox, channelId)
  } catch {
    return () => undefined
  }
}

export function dashboardReader(
  { config, ports, env }: Bootstrapped,
  fetch: typeof globalThis.fetch,
  logger: Logger,
): (accountId: string) => Promise<Dashboard> {
  const deps = {
    ports,
    channels: config.channels,
    sandboxOf: sandboxNames(env),
    providers: providerIds.filter(providerAccess(config).isOn),
    probes: clientProbes(config, fetch),
    now: Date.now,
    logger,
  }
  return accountId => readDashboard(deps, accountId)
}
