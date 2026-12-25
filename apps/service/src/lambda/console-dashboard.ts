import { readDashboard } from '@learnn/collaboration'
import { resolveProviderName } from '@learnn/execution'
import {
  clientProbes,
  loadSandboxConfig,
  providerIds,
  type Dashboard,
  type Logger,
  type SecretStore,
} from '@learnn/shared'
import { currentProviders } from '../provider-access.js'
import { linkedChannels } from '../repositories.js'
import { currentSlack, withSlack } from '../slack-access.js'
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
  keys: SecretStore | undefined,
  { fetch, logger }: { fetch: typeof globalThis.fetch; logger: Logger },
): (accountId: string) => Promise<Dashboard> {
  const access = currentProviders(ports.config, config)
  const environment = clientProbes(config, fetch)
  /** A saved Slack whose token cannot be read is down: the environment's is not in force. */
  const probesInForce = async () => {
    if (!keys || !(await ports.config.getWorkspace('slack'))?.access) return environment
    const source = { store: ports.config, config, secrets: keys, secret: 'botToken' as const }
    const slack = await currentSlack(source)().catch(() => undefined)
    if (slack) return clientProbes(withSlack(config, slack), fetch)
    return [
      { client: 'Slack' as const, check: async () => false },
      ...clientProbes({ telegram: config.telegram }, fetch),
    ]
  }
  const deps = {
    ports,
    sandboxOf: sandboxNames(env),
    now: Date.now,
    logger,
  }
  return async accountId => {
    const [{ isOn }, probes, channels] = await Promise.all([
      access(),
      probesInForce(),
      linkedChannels(config, ports.config),
    ])
    const providers = providerIds.filter(isOn)
    return readDashboard({ ...deps, probes, channels, providers }, accountId)
  }
}
