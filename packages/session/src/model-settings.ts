import type {
  ChannelDefaults,
  Effort,
  ModelEntry,
  ProviderId,
  ProviderSettings,
  ThreadSettings,
} from '@learnn/shared'

export type ModelChoice =
  | { ok: true; model: ModelEntry; effort?: Effort }
  | { ok: false; requested: string; allowed: string[] }

/** Ids of the listed models whose provider is on, in settings order. */
export function allowedModels(
  settings: ProviderSettings,
  isOn: (p: ProviderId) => boolean,
): string[] {
  return settings.models.filter(m => isOn(m.provider)).map(m => m.id)
}

export type SettingOrigin = 'thread' | 'channel' | 'default'

/** One field: thread over channel over org. */
export function resolveField<T>(
  thread: T | undefined,
  channel: T | undefined,
  org: T,
): { value: T; origin: SettingOrigin } {
  if (thread !== undefined) return { value: thread, origin: 'thread' }
  if (channel !== undefined) return { value: channel, origin: 'channel' }
  return { value: org, origin: 'default' }
}

/** Thread setting wins over the channel default, then the org default, per field. */
export function resolveModel(
  settings: ProviderSettings,
  thread: ThreadSettings,
  isOn: (p: ProviderId) => boolean,
  channel: Partial<ChannelDefaults> = {},
): ModelChoice {
  const requested = resolveField(thread.model, channel.model, settings.defaultModel).value
  const model = settings.models.find(m => m.id === requested)
  if (!model || !isOn(model.provider)) {
    return { ok: false, requested, allowed: allowedModels(settings, isOn) }
  }
  const effort = resolveField(thread.effort, channel.effort, settings.defaultEffort).value
  return model.effort && effort ? { ok: true, model, effort } : { ok: true, model }
}
