import { randomUUID } from 'node:crypto'
import {
  lockedFields,
  type AllowlistStore,
  type ConfigStore,
  type IdentityLinkStore,
  type LinkConfig,
  type ThreadKey,
  type ThreadSettings,
  type ThreadSettingsStore,
  type TuneValues,
} from '@learnn/shared'
import { authorize } from './authorize.js'
import {
  readEnvironments,
  type EnvironmentAccess,
  type EnvironmentChoices,
  type EnvironmentView,
} from './effective-environment.js'
import { signedUrl, type Requester } from './link-command.js'
import {
  changesLocked,
  freeValues,
  lockedValues,
  sandboxLock,
  type SandboxLockView,
} from './tune-lock.js'
import { verifyLinkToken } from './link-token.js'
import type { ChannelRepositories, RepositoryCheck } from './repository.js'
import {
  allowedValues,
  resolveThreadSettings,
  validateTuneValues,
  type EffectiveSettings,
  type TuneAllowedValues,
  type TuneScope,
} from './thread-settings.js'
import {
  checkTuneRepository,
  tuneRepository,
  type TuneRepository,
  type TuneRepositoryRefusal,
} from './tune-repository.js'

export interface TuneAccessDeps {
  links: Pick<IdentityLinkStore, 'findByChatUser'>
  allowlist: Pick<AllowlistStore, 'isAllowed'>
  config: LinkConfig | undefined
  /** Epoch ms. */
  now: () => number
  /** Undefined for a channel that is not configured. */
  scopeOf: (channelId: string) => TuneScope | undefined | Promise<TuneScope | undefined>
  environments: EnvironmentAccess
}

/** The channel's repositories; absent ⇒ Tune offers none. */
export interface TuneRepositoryDeps {
  repositories?: ((channelId: string) => Promise<ChannelRepositories>) | undefined
}

export interface TuneDeps extends TuneAccessDeps, TuneRepositoryDeps {
  /** Checks a chosen repository; absent ⇒ GitHub answers at use. */
  access?: RepositoryCheck | undefined
  threads: Pick<ThreadSettingsStore, 'getThreadSettings'>
  channels: Pick<ConfigStore, 'getChannelDefaults'>
}

/** A refusal says nothing about why, nor about the thread. */
export type TuneDenied =
  | { status: 'refused' }
  /** `linkUrl` opens the account link for the same requester; Tune then opens again. */
  | { status: 'unlinked'; linkUrl: string }

export type TuneAccess = { status: 'ok'; requester: Requester; scope: TuneScope } | TuneDenied

const REFUSED: TuneDenied = { status: 'refused' }

/** Checked on open, on save and before applying: the thread is the token's, the account the session's. */
export async function authorizeTune(
  { links, allowlist, config, now, scopeOf }: TuneAccessDeps,
  token: string,
  accountId: string,
): Promise<TuneAccess> {
  if (!config) return REFUSED
  const verdict = verifyLinkToken(config.signingKey, token, now(), 'tune')
  if (verdict.status !== 'valid') return REFUSED
  const { teamId, userId, channelId, threadTs, generation } = verdict.claims
  const identity = await links.findByChatUser({ teamId, userId })
  if (identity.generation !== generation) return REFUSED
  const requester = { teamId, userId, channelId, threadTs }
  if (!identity.account)
    return {
      status: 'unlinked',
      linkUrl: signedUrl(config, 'link', now(), { ...requester, generation }),
    }
  const scope = await scopeOf(channelId)
  if (identity.account.id !== accountId || !scope) return REFUSED
  if (!(await authorize(allowlist, channelId, userId))) return REFUSED
  return { status: 'ok', requester, scope }
}

export interface TuneSettings extends EffectiveSettings {
  /** Absent when no level chose one. */
  environment?: EnvironmentView | undefined
}

export const resolveTune = (
  thread: ThreadSettings,
  channel: ThreadSettings,
  scope: TuneScope,
  environments: EnvironmentChoices,
): TuneSettings => ({
  ...resolveThreadSettings(thread, channel, scope),
  // Locked without an effort: the channel's does not apply.
  ...(lockedFields(thread.lockedAgent).includes('effort') && {
    effort: { value: thread.effort, level: 'thread' as const },
  }),
  environment: environments.effective(thread, channel),
})

export interface TuneView {
  status: 'ok'
  settings: TuneSettings
  /** What each field falls back to without the thread's override. */
  defaults: TuneSettings
  allowed: TuneAllowedValues
  repository?: TuneRepository
  /** Once a sandbox exists: what it fixed. */
  locked?: SandboxLockView
}

export const tuneRepositories = async (
  { repositories }: TuneRepositoryDeps,
  channelId: string,
): Promise<ChannelRepositories> => (await repositories?.(channelId)) ?? { allowed: [] }

/** What Tune shows for the token's thread. */
export async function readTune(
  deps: TuneDeps,
  token: string,
  accountId: string,
): Promise<TuneView | TuneDenied> {
  const access = await authorizeTune(deps, token, accountId)
  if (access.status !== 'ok') return access
  const { requester, scope } = access
  const [thread, channel = {}, repositories, environments] = await Promise.all([
    deps.threads.getThreadSettings(requester),
    deps.channels.getChannelDefaults(requester.channelId),
    tuneRepositories(deps, requester.channelId),
    readEnvironments(deps.environments),
  ])
  const repository = tuneRepository(repositories, thread)
  const locked = sandboxLock(thread, environments.all)
  return {
    status: 'ok',
    settings: resolveTune(thread, channel, scope, environments),
    defaults: resolveTune({}, channel, scope, environments),
    allowed: allowedValues(scope, environments.options),
    ...(repository && { repository }),
    ...(locked && { locked }),
  }
}

/** A save handed to the thread's queue; who and where are read again from the token. */
export interface TuneSave {
  id: string
  token: string
  accountId: string
  /** Epoch ms: the token had to be valid then, however long the queue takes. */
  acceptedAt: number
  values: TuneValues
}

export type TuneRequested =
  | { status: 'sent' }
  | { status: 'invalid'; allowed: TuneAllowedValues & { repos?: readonly string[] } }
  | Exclude<TuneRepositoryRefusal, { status: 'repository-not-allowed' }>
  | { status: 'sandbox-locked'; locked: SandboxLockView }
  | TuneDenied

/** Checks a save and hands it off; nothing is changed here. */
export async function requestTune(
  deps: TuneDeps & { handOff: (save: TuneSave, thread: ThreadKey) => Promise<void> },
  token: string,
  accountId: string,
  input: unknown,
): Promise<TuneRequested> {
  const acceptedAt = deps.now()
  const access = await authorizeTune({ ...deps, now: () => acceptedAt }, token, accountId)
  if (access.status !== 'ok') return access
  const [{ options, all }, saved, repositories] = await Promise.all([
    readEnvironments(deps.environments),
    deps.threads.getThreadSettings(access.requester),
    tuneRepositories(deps, access.requester.channelId),
  ])
  const locked = changesLocked(saved, input) && sandboxLock(saved, all)
  if (locked) return { status: 'sandbox-locked', locked }
  const checked = validateTuneValues(freeValues(saved, input), access.scope, options)
  if (!checked.ok) return { status: 'invalid', allowed: checked.allowed }
  const refused = await checkTuneRepository(repositories, saved, checked.values.repo, deps.access)
  if (refused?.status === 'repository-not-allowed')
    return {
      status: 'invalid',
      allowed: { ...allowedValues(access.scope, options), repos: repositories.allowed },
    }
  if (refused) return refused
  const { teamId, channelId, threadTs } = access.requester
  await deps.handOff(
    {
      ...{ id: randomUUID(), token, accountId, acceptedAt },
      values: { ...checked.values, ...lockedValues(saved) },
    },
    { teamId, channelId, threadTs },
  )
  return { status: 'sent' }
}
