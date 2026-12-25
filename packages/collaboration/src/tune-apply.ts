import type {
  ConfigStore,
  PublishLedger,
  ThreadSettings,
  ThreadSettingsStore,
  TuneValues,
} from '@learnn/shared'
import { readEnvironments } from './effective-environment.js'
import { presentSandboxLocked, presentTuneNote } from './present.js'
import { validateTuneValues, type TuneScope } from './thread-settings.js'
import { changesLocked, freeValues, lockedValues, sandboxLock, withoutLocked } from './tune-lock.js'
import { checkTuneRepository, repositoryChange } from './tune-repository.js'
import {
  authorizeTune,
  resolveTune,
  tuneRepositories,
  type TuneAccess,
  type TuneAccessDeps,
  type TuneRepositoryDeps,
  type TuneSave,
  type TuneSettings,
} from './tune.js'

export interface ApplyTuneDeps extends Omit<TuneAccessDeps, 'now'>, TuneRepositoryDeps {
  threads: ThreadSettingsStore
  channels: Pick<ConfigStore, 'getChannelDefaults'>
  ledger: Pick<PublishLedger, 'has' | 'record'>
  publish: (note: { channelId: string; threadTs: string; text: string }) => Promise<void>
}

/** Every field but the repository, so that an absent one is cleared. */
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

/** The noted changes with their patch, or why there is nothing to apply. */
async function planTune(
  deps: ApplyTuneDeps,
  { requester: { channelId }, scope }: Extract<TuneAccess, { status: 'ok' }>,
  before: ThreadSettings,
  input: TuneValues,
) {
  const environments = await readEnvironments(deps.environments)
  if (changesLocked(before, input)) return 'locked'
  const checked = validateTuneValues(freeValues(before, input), scope, environments.options)
  if (!checked.ok) return 'refused'
  const values = { ...checked.values, ...lockedValues(before) }
  const repositories = await tuneRepositories(deps, channelId)
  if (await checkTuneRepository(repositories, before, values.repo)) return 'refused'
  const channel = (await deps.channels.getChannelDefaults(channelId)) ?? {}
  const patch = patchOf(values)
  const resolve = (thread: ThreadSettings) => resolveTune(thread, channel, scope, environments)
  const { changes, effortNotSent } = changesOf(
    resolve(before),
    resolve({ ...patch, lockedAgent: before.lockedAgent } as ThreadSettings),
    scope,
  )
  const repo = repositoryChange(repositories, before, values.repo)
  const noted = [...changes, ...(repo ? [{ field: 'repo' as const, ...repo }] : [])]
  if (!noted.length) return 'unchanged'
  return {
    noted,
    effortNotSent,
    patch: { ...withoutLocked(before, patch), ...(repo && { repo: repo.repo }) },
    undo: { ...withoutLocked(before, patchOf(before)), ...(repo && { repo: before.repo }) },
  }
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
  const { requester } = access
  const { channelId, threadTs, userId } = requester
  const refuseLocked = async (saved: ThreadSettings) => {
    const locked = sandboxLock(saved, await deps.environments.store.listEnvironments())
    if (locked) await publish({ channelId, threadTs, text: presentSandboxLocked(locked) })
    await ledger.record(key)
    return 'refused' as const
  }
  const before = await threads.getThreadSettings(requester)
  const plan = await planTune(deps, access, before, save.values)
  if (plan === 'locked') return refuseLocked(before)
  if (typeof plan === 'string') return plan
  // False once a sandbox locked the repository or the environment meanwhile.
  if (!(await threads.setThreadSettings(requester, plan.patch))) {
    const now = await threads.getThreadSettings(requester)
    return changesLocked(now, save.values) ? refuseLocked(now) : 'refused'
  }
  try {
    const text = presentTuneNote(userId, plan.noted, plan.effortNotSent)
    await publish({ channelId, threadTs, text })
  } catch (error) {
    await threads.setThreadSettings(requester, plan.undo)
    throw error
  }
  await ledger.record(key)
  return 'applied'
}
