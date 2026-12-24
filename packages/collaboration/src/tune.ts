import { randomUUID } from 'node:crypto'
import type {
  AllowlistStore,
  ConfigStore,
  IdentityLinkStore,
  LinkConfig,
  ThreadKey,
  ThreadSettingsStore,
  TuneValues,
} from '@learnn/shared'
import { authorize } from './authorize.js'
import { signedUrl, type Requester } from './link-command.js'
import { verifyLinkToken } from './link-token.js'
import {
  allowedValues,
  resolveThreadSettings,
  validateTuneValues,
  type EffectiveSettings,
  type TuneAllowedValues,
  type TuneScope,
} from './thread-settings.js'

export interface TuneAccessDeps {
  links: Pick<IdentityLinkStore, 'findByChatUser'>
  allowlist: Pick<AllowlistStore, 'isAllowed'>
  config: LinkConfig | undefined
  /** Epoch ms. */
  now: () => number
  /** Undefined for a channel that is not configured. */
  scopeOf: (channelId: string) => TuneScope | undefined | Promise<TuneScope | undefined>
}

export interface TuneDeps extends TuneAccessDeps {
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

export interface TuneView {
  status: 'ok'
  settings: EffectiveSettings
  /** What each field falls back to without the thread's override. */
  defaults: EffectiveSettings
  allowed: TuneAllowedValues
}

/** What Tune shows for the token's thread. */
export async function readTune(
  deps: TuneDeps,
  token: string,
  accountId: string,
): Promise<TuneView | TuneDenied> {
  const access = await authorizeTune(deps, token, accountId)
  if (access.status !== 'ok') return access
  const { requester, scope } = access
  const [thread, channel = {}] = await Promise.all([
    deps.threads.getThreadSettings(requester),
    deps.channels.getChannelDefaults(requester.channelId),
  ])
  return {
    status: 'ok',
    settings: resolveThreadSettings(thread, channel, scope),
    defaults: resolveThreadSettings({}, channel, scope),
    allowed: allowedValues(scope),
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

/** Checks a save and hands it off; nothing is changed here. */
export async function requestTune(
  deps: TuneAccessDeps & { handOff: (save: TuneSave, thread: ThreadKey) => Promise<void> },
  token: string,
  accountId: string,
  input: unknown,
): Promise<{ status: 'sent' } | { status: 'invalid'; allowed: TuneAllowedValues } | TuneDenied> {
  const acceptedAt = deps.now()
  const access = await authorizeTune({ ...deps, now: () => acceptedAt }, token, accountId)
  if (access.status !== 'ok') return access
  const checked = validateTuneValues(input, access.scope)
  if (!checked.ok) return { status: 'invalid', allowed: checked.allowed }
  const { teamId, channelId, threadTs } = access.requester
  await deps.handOff(
    { id: randomUUID(), token, accountId, acceptedAt, values: checked.values },
    { teamId, channelId, threadTs },
  )
  return { status: 'sent' }
}
