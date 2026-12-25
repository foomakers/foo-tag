import {
  presentSandboxLocked,
  presentSetting,
  presentSettingRefused,
  type SettingsCommand,
} from '@learnn/collaboration'
import {
  efforts,
  lockedFields,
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

const isLocked = ({ lockedAgent }: ThreadSettings, field: SettingsCommand['field']) =>
  lockedFields(lockedAgent).includes(field)

const fixed = ({ model, effort }: ThreadSettings) => ({ model, effort })

function patchOf(command: SettingsCommand) {
  const { field } = command
  if (command.action !== 'set') return { [field]: undefined }
  const { value } = command
  return field === 'model' ? { model: value } : { effort: efforts.find(e => e === value) }
}

/** Saves a change, or answers why it was refused. */
async function change(
  { threads }: ModelSettingsDeps,
  thread: ThreadKey,
  command: SettingsCommand,
  access: ModelAccess,
): Promise<string | undefined> {
  const { field } = command
  const before = await threads.getThreadSettings(thread)
  if (isLocked(before, field)) return presentSandboxLocked(fixed(before))
  const allowed = allowedValues(access, field)
  if (command.action === 'set' && !allowed.includes(command.value))
    return presentSettingRefused(field, allowed)
  if (await threads.setThreadSettings(thread, patchOf(command))) return undefined
  // A sandbox started meanwhile.
  return presentSandboxLocked(fixed(await threads.getThreadSettings(thread)))
}

/** Show, set or clear the thread's model or effort and return the reply text. */
export async function applySettingsCommand(
  deps: ModelSettingsDeps,
  thread: ThreadKey,
  command: SettingsCommand,
): Promise<string> {
  const access = await deps.access()
  const refusal =
    command.action === 'show' ? undefined : await change(deps, thread, command, access)
  if (refusal) return refusal
  return describeSetting(
    access,
    command,
    await deps.threads.getThreadSettings(thread),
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
