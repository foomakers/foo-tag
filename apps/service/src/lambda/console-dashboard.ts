import { readDashboard } from '@learnn/collaboration'
import { resolveProviderName } from '@learnn/execution'
import {
  clientProbes,
  loadSandboxConfig,
  providerIds,
  type Dashboard,
  type Logger,
} from '@learnn/shared'
import { currentProviders } from '../provider-access.js'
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
  const access = currentProviders(ports.config, config)
  const environment = clientProbes(config, fetch)
  /** The console cannot read a saved token: a Slack it connected is listed, never probed. */
  const probesInForce = async () =>
    (await ports.config.getWorkspace('slack'))?.access
      ? [
          { client: 'Slack' as const, check: async () => true },
          ...clientProbes({ telegram: config.telegram }, fetch),
        ]
      : environment
  const deps = {
    ports,
    channels: config.channels,
    sandboxOf: sandboxNames(env),
    now: Date.now,
    logger,
  }
  return async accountId => {
    const [{ isOn }, probes] = await Promise.all([access(), probesInForce()])
    return readDashboard({ ...deps, probes, providers: providerIds.filter(isOn) }, accountId)
  }
}
