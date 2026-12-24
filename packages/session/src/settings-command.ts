import { presentSetting, presentSettingRefused, type SettingsCommand } from '@learnn/collaboration'
import {
  efforts,
  type ProviderId,
  type ProviderSettings,
  type ThreadKey,
  type ThreadSettings,
  type ThreadSettingsStore,
} from '@learnn/shared'
import { allowedModels } from './model-settings.js'

export interface ModelSettingsDeps {
  settings: ProviderSettings
  isOn: (p: ProviderId) => boolean
  threads: ThreadSettingsStore
}

const allowedValues = ({ settings, isOn }: ModelSettingsDeps, field: 'model' | 'effort') =>
  field === 'model' ? allowedModels(settings, isOn) : [...efforts]

/** Show, set or clear the thread's model or effort and return the reply text. */
export async function applySettingsCommand(
  deps: ModelSettingsDeps,
  thread: ThreadKey,
  command: SettingsCommand,
): Promise<string> {
  const { threads } = deps
  const { field } = command
  if (command.action === 'set') {
    const allowed = allowedValues(deps, field)
    if (!allowed.includes(command.value)) return presentSettingRefused(field, allowed)
    const { value } = command
    await threads.setThreadSettings(
      thread,
      field === 'model' ? { model: value } : { effort: efforts.find(e => e === value) },
    )
  } else if (command.action === 'clear') {
    await threads.setThreadSettings(thread, { [field]: undefined })
  }
  return describeSetting(deps, command, await threads.getThreadSettings(thread))
}

function describeSetting(
  deps: ModelSettingsDeps,
  { field, action }: SettingsCommand,
  saved: ThreadSettings,
): string {
  const { settings, isOn } = deps
  const modelId = saved.model ?? settings.defaultModel
  const model = settings.models.find(m => m.id === modelId)
  const usable = model && isOn(model.provider) ? model : undefined
  const effort = saved.effort ?? settings.defaultEffort
  return presentSetting({
    field,
    action,
    allowed: allowedValues(deps, field),
    value: field === 'model' ? modelId : effort,
    origin: saved[field] === undefined ? 'default' : 'thread',
    unavailable: field === 'model' && !usable,
    notSent: effort !== undefined && !!usable && !usable.effort,
  })
}
