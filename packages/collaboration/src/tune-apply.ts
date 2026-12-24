import type {
  ConfigStore,
  PublishLedger,
  ThreadSettings,
  ThreadSettingsStore,
  TuneValues,
} from '@learnn/shared'
import { readEnvironments } from './effective-environment.js'
import { presentTuneNote } from './present.js'
import { validateTuneValues, type TuneScope } from './thread-settings.js'
import {
  authorizeTune,
  resolveTune,
  type TuneAccessDeps,
  type TuneSave,
  type TuneSettings,
} from './tune.js'

export interface ApplyTuneDeps extends Omit<TuneAccessDeps, 'now'> {
  threads: ThreadSettingsStore
  channels: Pick<ConfigStore, 'getChannelDefaults'>
  ledger: Pick<PublishLedger, 'has' | 'record'>
  publish: (note: { channelId: string; threadTs: string; text: string }) => Promise<void>
}

/** Every field, so that an absent one is cleared. */
const patchOf = ({ model, effort, connectors, environmentId }: ThreadSettings | TuneValues) => ({
  model: model ?? undefined,
  effort: effort ?? undefined,
  connectors: connectors ?? undefined,
  environmentId: environmentId ?? undefined,
})

/** As the note shows them: the environment by name, none as an empty list. */
const shown = ({ environment, ...answers }: TuneSettings) => ({
  ...answers,
  environment: {
    value: environment ? [environment.name] : [],
    level: environment?.level ?? ('org' as const),
  },
})

function changesOf(before: TuneSettings, after: TuneSettings, scope: TuneScope) {
  const from = shown(before)
  const to = shown(after)
  const changes = (['model', 'effort', 'connectors', 'environment'] as const)
    .filter(field => JSON.stringify(from[field]) !== JSON.stringify(to[field]))
    .map(field => ({ field, from: from[field], to: to[field] }))
  const effortNotSent =
    changes.some(c => c.field === 'model' || c.field === 'effort') &&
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
  const environments = await readEnvironments(deps.environments)
  const checked = validateTuneValues(save.values, scope, environments.options)
  if (!checked.ok) return 'refused'
  const before = await threads.getThreadSettings(requester)
  const channel = (await deps.channels.getChannelDefaults(requester.channelId)) ?? {}
  const after = patchOf(checked.values)
  const resolve = (thread: ThreadSettings) => resolveTune(thread, channel, scope, environments)
  const { changes, effortNotSent } = changesOf(
    resolve(before),
    resolve(after as ThreadSettings),
    scope,
  )
  if (!changes.length) return 'unchanged'
  await threads.setThreadSettings(requester, after)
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
