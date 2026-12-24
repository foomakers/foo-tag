import { presentSetting, presentSettingRefused, type SettingsCommand } from '@learnn/collaboration'
import {
  efforts,
  type ChannelDefaults,
  type ConfigStore,
  type ProviderId,
  type ProviderSettings,
  type ThreadKey,
  type ThreadSettings,
  type ThreadSettingsStore,
} from '@learnn/shared'
import { allowedModels, resolveField } from './model-settings.js'

/** The provider settings in force and which providers are on. */
export interface ModelAccess {
  settings: ProviderSettings
  isOn: (p: ProviderId) => boolean
}

export interface ModelSettingsDeps {
  /** Asked on every use: an admin can change the settings at any time. */
  access: () => Promise<ModelAccess>
  threads: ThreadSettingsStore
  channels: Pick<ConfigStore, 'getChannelDefaults'>
}

const allowedValues = ({ settings, isOn }: ModelAccess, field: 'model' | 'effort') =>
  field === 'model' ? allowedModels(settings, isOn) : [...efforts]

/** Show, set or clear the thread's model or effort and return the reply text. */
export async function applySettingsCommand(
  deps: ModelSettingsDeps,
  thread: ThreadKey,
  command: SettingsCommand,
): Promise<string> {
  const { threads } = deps
  const access = await deps.access()
  const { field } = command
  if (command.action === 'set') {
    const allowed = allowedValues(access, field)
    if (!allowed.includes(command.value)) return presentSettingRefused(field, allowed)
    const { value } = command
    await threads.setThreadSettings(
      thread,
      field === 'model' ? { model: value } : { effort: efforts.find(e => e === value) },
    )
  } else if (command.action === 'clear') {
    await threads.setThreadSettings(thread, { [field]: undefined })
  }
  return describeSetting(
    access,
    command,
    await threads.getThreadSettings(thread),
    (await deps.channels.getChannelDefaults(thread.channelId)) ?? {},
  )
}

function describeSetting(
  access: ModelAccess,
  { field, action }: SettingsCommand,
  saved: ThreadSettings,
  channel: Partial<ChannelDefaults>,
): string {
  const { settings, isOn } = access
  const shownModel = resolveField(saved.model, channel.model, settings.defaultModel)
  const shownEffort = resolveField(saved.effort, channel.effort, settings.defaultEffort)
  const modelId = shownModel.value
  const model = settings.models.find(m => m.id === modelId)
  const usable = model && isOn(model.provider) ? model : undefined
  const effort = shownEffort.value
  return presentSetting({
    field,
    action,
    allowed: allowedValues(access, field),
    value: field === 'model' ? modelId : effort,
    origin: (field === 'model' ? shownModel : shownEffort).origin,
    unavailable: field === 'model' && !usable,
    notSent: effort !== undefined && !!usable && !usable.effort,
  })
}
