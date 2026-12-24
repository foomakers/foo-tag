import type { TuneScope } from '@learnn/collaboration'
import { enabledConnectors } from '@learnn/connectors'
import { allowedModels, type AppConfig, type ConfigStore } from '@learnn/shared'
import { currentProviders } from './provider-access.js'

/** What each configured channel may choose in Tune, from the providers and Connectors in force; undefined for any other channel. */
export function tuneScopes(
  config: AppConfig,
  store: Pick<ConfigStore, 'getProviderSettings' | 'listConnectors'>,
): (channelId: string) => Promise<TuneScope | undefined> {
  const providers = currentProviders(store, config)
  return async channelId => {
    const channel = config.channels.find(c => c.channelId === channelId)
    if (!channel) return undefined
    const [{ settings, isOn }, all] = await Promise.all([providers(), store.listConnectors()])
    const models = allowedModels(settings, isOn)
    const withoutEffort = models.filter(id => !settings.models.find(m => m.id === id)?.effort)
    const org = { model: settings.defaultModel, effort: settings.defaultEffort }
    const connectors = enabledConnectors(all, channel).map(d => d.id)
    return { models, connectors, org, withoutEffort }
  }
}
