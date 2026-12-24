import type { TuneScope } from '@learnn/collaboration'
import {
  allowedModels,
  legacyProviderSettings,
  type AppConfig,
  type ProviderId,
  type ProviderSettings,
} from '@learnn/shared'

/** The configured models and which providers have a key. */
export function providersOf(config: AppConfig): {
  settings: ProviderSettings
  isOn: (p: ProviderId) => boolean
} {
  return {
    settings: config.providers ?? legacyProviderSettings(config.anthropic.model),
    isOn: p => p === 'anthropic' || config[p] !== undefined,
  }
}

/** What each configured channel may choose in Tune; undefined for any other channel. */
export function tuneScopes(config: AppConfig): (channelId: string) => TuneScope | undefined {
  const { settings, isOn } = providersOf(config)
  const models = allowedModels(settings, isOn)
  const withoutEffort = models.filter(id => !settings.models.find(m => m.id === id)?.effort)
  const org = { model: settings.defaultModel, effort: settings.defaultEffort }
  return channelId => {
    const channel = config.channels.find(c => c.channelId === channelId)
    return channel && { models, connectors: channel.connectors ?? [], org, withoutEffort }
  }
}
