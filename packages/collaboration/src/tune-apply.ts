import type {
  ConfigStore,
  PublishLedger,
  ThreadSettings,
  ThreadSettingsStore,
  TuneValues,
} from '@learnn/shared'
import { presentTuneNote } from './present.js'
import {
  resolveThreadSettings,
  validateTuneValues,
  type EffectiveSettings,
  type TuneScope,
} from './thread-settings.js'
import { authorizeTune, type TuneAccessDeps, type TuneSave } from './tune.js'

export interface ApplyTuneDeps extends Omit<TuneAccessDeps, 'now'> {
  threads: ThreadSettingsStore
  channels: Pick<ConfigStore, 'getChannelDefaults'>
  ledger: Pick<PublishLedger, 'has' | 'record'>
  publish: (note: { channelId: string; threadTs: string; text: string }) => Promise<void>
}

/** Every field, so that an absent one is cleared. */
const patchOf = ({ model, effort, connectors }: ThreadSettings | TuneValues) => ({
  model: model ?? undefined,
  effort: effort ?? undefined,
  connectors: connectors ?? undefined,
})

function changesOf(
  before: ThreadSettings,
  values: TuneValues,
  channel: ThreadSettings,
  scope: TuneScope,
) {
  const from = resolveThreadSettings(before, channel, scope)
  const to = resolveThreadSettings(patchOf(values) as ThreadSettings, channel, scope)
  const changes = (['model', 'effort', 'connectors'] as const satisfies (keyof EffectiveSettings)[])
    .filter(field => JSON.stringify(from[field]) !== JSON.stringify(to[field]))
    .map(field => ({ field, from: from[field], to: to[field] }))
  const effortNotSent =
    changes.some(c => c.field !== 'connectors') &&
    to.effort.value !== undefined &&
    scope.withoutEffort.includes(to.model.value)
  return { changes, effortNotSent }
}

/**
 * Applies a queued save after checking it again, and notes the change in the thread once.
 * A failure throws with the previous settings in place, so a redelivery starts over.
 */
export async function applyTune(
  deps: ApplyTuneDeps,
  save: TuneSave,
): Promise<'applied' | 'unchanged' | 'refused'> {
  const { threads, ledger, publish } = deps
  const key = `tune/${save.id}`
  if (await ledger.has(key)) return 'unchanged'
  const now = () => save.acceptedAt
  const access = await authorizeTune({ ...deps, now }, save.token, save.accountId)
  if (access.status !== 'ok') return 'refused'
  const { requester, scope } = access
  const checked = validateTuneValues(save.values, scope)
  if (!checked.ok) return 'refused'
  const before = await threads.getThreadSettings(requester)
  const channel = (await deps.channels.getChannelDefaults(requester.channelId)) ?? {}
  const { changes, effortNotSent } = changesOf(before, checked.values, channel, scope)
  if (!changes.length) return 'unchanged'
  await threads.setThreadSettings(requester, patchOf(checked.values))
  const { channelId, threadTs, userId } = requester
  try {
    await publish({ channelId, threadTs, text: presentTuneNote(userId, changes, effortNotSent) })
  } catch (error) {
    await threads.setThreadSettings(requester, patchOf(before))
    throw error
  }
  await ledger.record(key)
  return 'applied'
}
