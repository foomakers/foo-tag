import type { TuneScope } from '@learnn/collaboration'
import { allowedModels, providerAccess, type AppConfig } from '@learnn/shared'

/** What each configured channel may choose in Tune; undefined for any other channel. */
export function tuneScopes(config: AppConfig): (channelId: string) => TuneScope | undefined {
  const { settings, isOn } = providerAccess(config)
  const models = allowedModels(settings, isOn)
  const withoutEffort = models.filter(id => !settings.models.find(m => m.id === id)?.effort)
  const org = { model: settings.defaultModel, effort: settings.defaultEffort }
  return channelId => {
    const channel = config.channels.find(c => c.channelId === channelId)
    return channel && { models, connectors: channel.connectors ?? [], org, withoutEffort }
  }
}
