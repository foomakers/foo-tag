import {
  allowedModels,
  lockedFields,
  type ChannelDefaults,
  type Effort,
  type ModelEntry,
  type ProviderId,
  type ProviderSettings,
  type ThreadSettings,
} from '@learnn/shared'

export type ModelChoice =
  | { ok: true; model: ModelEntry; effort?: Effort }
  | { ok: false; requested: string; origin: SettingOrigin; allowed: string[] }

export { allowedModels }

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
  const { value: requested, origin } = resolveField(
    thread.model,
    channel.model,
    settings.defaultModel,
  )
  const model = settings.models.find(m => m.id === requested)
  if (!model || !isOn(model.provider)) {
    return { ok: false, requested, origin, allowed: allowedModels(settings, isOn) }
  }
  // Locked with its sandbox, the thread's own effort stands, unset included.
  const effort = lockedFields(thread.lockedAgent).includes('effort')
    ? thread.effort
    : resolveField(thread.effort, channel.effort, settings.defaultEffort).value
  return model.effort && effort ? { ok: true, model, effort } : { ok: true, model }
}
