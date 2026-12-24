import type { TuneScope } from '@learnn/collaboration'
import { allowedModels, type AppConfig, type ConfigStore } from '@learnn/shared'
import { currentProviders } from './provider-access.js'

/** What each configured channel may choose in Tune, from the providers in force; undefined for any other channel. */
export function tuneScopes(
  config: AppConfig,
  store: Pick<ConfigStore, 'getProviderSettings'>,
): (channelId: string) => Promise<TuneScope | undefined> {
  const providers = currentProviders(store, config)
  return async channelId => {
    const channel = config.channels.find(c => c.channelId === channelId)
    if (!channel) return undefined
    const { settings, isOn } = await providers()
    const models = allowedModels(settings, isOn)
    const withoutEffort = models.filter(id => !settings.models.find(m => m.id === id)?.effort)
    const org = { model: settings.defaultModel, effort: settings.defaultEffort }
    return { models, connectors: channel.connectors ?? [], org, withoutEffort }
  }
}
