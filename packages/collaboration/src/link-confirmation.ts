import type {
  GoogleAccount,
  IdentityLinkStore,
  LinkAttempt,
  LinkConfig,
  Question,
  RaiseQuestion,
} from '@learnn/shared'
import { verifyLinkToken } from './link-token.js'
import {
  presentLinkAlreadyLinked,
  presentLinkCancelled,
  presentLinkConfirmed,
  presentLinkExpired,
  presentLinkPrompt,
  presentLinkStale,
  presentUnlinkCancelled,
  presentUnlinked,
  presentUnlinkPrompt,
  presentUnlinkStale,
} from './present.js'

/** Option labels of the link confirmation and its question action. */
export const LINK_ACTION = 'link'
export const LINK_CONFIRM = 'Confirm'
export const LINK_CANCEL = 'Cancel'

/** What the console hands to the thread once the page is confirmed. */
export interface LinkConfirmation {
  tokenId: string
  teamId: string
  userId: string
  channelId: string
  threadTs: string
  email: string
  expiresAt: number
}

export interface LinkConfirmationDeps {
  store: Pick<IdentityLinkStore, 'findByChatUser' | 'findByAccount' | 'redeemToken'>
  config: LinkConfig
  now?: () => number
  handOff: (confirmation: LinkConfirmation) => Promise<void>
}

export type LinkPage =
  | { status: 'confirm' | 'sent' | 'linked'; user: { teamId: string; userId: string } }
  | { status: 'refused'; reason: 'invalid' | 'already-linked' }

const refused = (reason: 'invalid' | 'already-linked'): LinkPage => ({ status: 'refused', reason })

/** Read-only: what the page may show for this token and the signed-in account. */
async function inspect(
  { store, config, now = Date.now }: LinkConfirmationDeps,
  token: string,
  account: GoogleAccount,
) {
  const verdict = verifyLinkToken(config.signingKey, token, now())
  if (verdict.status !== 'valid') return refused('invalid')
  const { claims } = verdict
  const user = { teamId: claims.teamId, userId: claims.userId }
  const identity = await store.findByChatUser(user)
  if (identity.generation !== claims.generation) return refused('invalid')
  if (identity.account) {
    return identity.account.id === account.id ? { status: 'linked' as const, user } : conflict()
  }
  const owner = await store.findByAccount(user.teamId, account.id)
  if (owner) return conflict()
  return { claims, user }
}

const conflict = () => refused('already-linked')

export async function previewLink(
  deps: LinkConfirmationDeps,
  token: string,
  account: GoogleAccount,
): Promise<LinkPage> {
  const seen = await inspect(deps, token, account)
  return 'claims' in seen ? { status: 'confirm', user: seen.user } : seen
}

/** Redeems the token once and hands the confirmation to the thread. */
export async function requestLinkConfirmation(
  deps: LinkConfirmationDeps,
  token: string,
  account: GoogleAccount,
): Promise<LinkPage> {
  const seen = await inspect(deps, token, account)
  if (!('claims' in seen)) return seen
  const { claims, user } = seen
  const expiresAt = (deps.now ?? Date.now)() + deps.config.ttlMs
  const attempt: LinkAttempt = {
    tokenId: claims.tokenId,
    user,
    generation: claims.generation,
    account,
    expiresAt,
  }
  if (!(await deps.store.redeemToken(attempt, (deps.now ?? Date.now)()))) return refused('invalid')
  await deps.handOff({
    tokenId: claims.tokenId,
    ...user,
    channelId: claims.channelId,
    threadTs: claims.threadTs,
    email: account.email,
    expiresAt,
  })
  return { status: 'sent', user }
}

/** The question for the link's chat user only; expires with the redemption. */
export function linkQuestion(c: LinkConfirmation): RaiseQuestion {
  return {
    teamId: c.teamId,
    channelId: c.channelId,
    threadTs: c.threadTs,
    jobId: c.tokenId,
    requesterId: c.userId,
    action: LINK_ACTION,
    prompt: presentLinkPrompt(c.email),
    options: [LINK_CONFIRM, LINK_CANCEL],
    expiresAt: c.expiresAt,
  }
}

/** The answered question → the thread's text. Links from the stored redemption only. */
export async function completeLink(
  store: Pick<IdentityLinkStore, 'takeRedeemed' | 'link'>,
  question: Question,
  now: number,
): Promise<string> {
  if (question.chosenOption !== LINK_CONFIRM) return presentLinkCancelled()
  const attempt = await store.takeRedeemed(question.jobId, now)
  if (!attempt) return presentLinkExpired()
  const outcome = await store.link(attempt)
  if (outcome === 'linked') return presentLinkConfirmed(attempt.account.email)
  return outcome === 'stale' ? presentLinkStale() : presentLinkAlreadyLinked()
}

export const UNLINK_ACTION = 'unlink'
export const UNLINK_CONFIRM = 'Unlink'
export const UNLINK_CANCEL = 'Cancel'

/** The question for the linked chat user only; `jobId` carries the generation it unlinks. */
export function unlinkQuestion(
  where: { teamId: string; userId: string; channelId: string; threadTs: string },
  generation: number,
  email: string,
  expiresAt: number,
): RaiseQuestion {
  const { userId, ...thread } = where
  return {
    ...thread,
    jobId: String(generation),
    requesterId: userId,
    action: UNLINK_ACTION,
    prompt: presentUnlinkPrompt(email),
    options: [UNLINK_CONFIRM, UNLINK_CANCEL],
    expiresAt,
  }
}

/** The answered question → the thread's text; unlinks the generation the question was asked for. */
export async function completeUnlink(
  store: Pick<IdentityLinkStore, 'unlink'>,
  question: Question,
): Promise<string> {
  if (question.chosenOption !== UNLINK_CONFIRM) return presentUnlinkCancelled()
  const user = { teamId: question.teamId, userId: question.allowedAnswerers[0] ?? '' }
  const outcome = await store.unlink(user, Number(question.jobId))
  return outcome === 'unlinked' ? presentUnlinked() : presentUnlinkStale()
}
