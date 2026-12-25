import { readDashboard, type DashboardDeps } from '@learnn/collaboration'
import { resolveProviderName } from '@learnn/execution'
import { sandboxPlanner } from '@learnn/session'
import {
  clientProbes,
  loadSandboxConfig,
  providerIds,
  type Dashboard,
  type Logger,
} from '@learnn/shared'
import { currentProviders } from '../provider-access.js'
import { linkedChannels } from '../repositories.js'
import type { Bootstrapped } from './bootstrap.js'

/** The sandbox only names a column here: a config the runs would refuse leaves it out. */
function sandboxNames({ config, ports, env }: Bootstrapped): DashboardDeps['sandboxOf'] {
  const { providerOf } = sandboxPlanner({
    access: currentProviders(ports.config, config),
    threads: ports.collaboration.threadSettings,
    channels: ports.config,
    environments: ports.config,
    agents: () => [],
    legacy: channelId => resolveProviderName(loadSandboxConfig(env), channelId),
  })
  return thread => providerOf(thread).catch(() => undefined)
}

export function dashboardReader(
  boot: Bootstrapped,
  fetch: typeof globalThis.fetch,
  logger: Logger,
): (accountId: string) => Promise<Dashboard> {
  const { config, ports } = boot
  const access = currentProviders(ports.config, config)
  const deps = {
    ports,
    sandboxOf: sandboxNames(boot),
    probes: clientProbes(config, fetch),
    now: Date.now,
    logger,
  }
  return async accountId => {
    const [{ isOn }, channels] = await Promise.all([access(), linkedChannels(config, ports.config)])
    return readDashboard({ ...deps, channels, providers: providerIds.filter(isOn) }, accountId)
  }
}
