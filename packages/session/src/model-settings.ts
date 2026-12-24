import {
  allowedModels,
  type Effort,
  type ModelEntry,
  type ProviderId,
  type ProviderSettings,
  type ThreadSettings,
} from '@learnn/shared'

export { allowedModels }

export type ModelChoice =
  | { ok: true; model: ModelEntry; effort?: Effort }
  | { ok: false; requested: string; allowed: string[] }

/** Thread setting wins over the org default, for model and effort independently. */
export function resolveModel(
  settings: ProviderSettings,
  thread: ThreadSettings,
  isOn: (p: ProviderId) => boolean,
): ModelChoice {
  const requested = thread.model ?? settings.defaultModel
  const model = settings.models.find(m => m.id === requested)
  if (!model || !isOn(model.provider)) {
    return { ok: false, requested, allowed: allowedModels(settings, isOn) }
  }
  const effort = thread.effort ?? settings.defaultEffort
  return model.effort && effort ? { ok: true, model, effort } : { ok: true, model }
}
