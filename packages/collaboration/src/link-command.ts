import { randomUUID } from 'node:crypto'
import type { GoogleAccount, IdentityLinkStore, LinkConfig } from '@learnn/shared'
import { mintLinkToken, type LinkClaims } from './link-token.js'

export type AccountCommand = 'link' | 'unlink'

export const parseAccountCommand = (text: string): AccountCommand | null => {
  const word = text.trim().toLowerCase()
  return word === 'link' || word === 'unlink' ? word : null
}

export interface IssueLinkDeps {
  store: Pick<IdentityLinkStore, 'findByChatUser'>
  config: LinkConfig | undefined
  now?: () => number
}

export type IssuedLink =
  | { kind: 'issued'; url: string }
  | { kind: 'linked'; account: GoogleAccount }
  | { kind: 'disabled' }

/** A chat user in the thread they wrote in, as delivered by the platform. */
export type Requester = Pick<LinkClaims, 'teamId' | 'userId' | 'channelId' | 'threadTs'>

/** A console address carrying a new signed token, in the fragment. */
export function signedUrl(
  config: LinkConfig,
  page: 'link' | 'tune',
  now: number,
  claims: Omit<LinkClaims, 'tokenId' | 'expiresAt'>,
): string {
  const expiresAt = now + config.ttlMs
  const token = mintLinkToken(config.signingKey, { ...claims, tokenId: randomUUID(), expiresAt })
  return `${config.consoleUrl}/${page}#${token}`
}

/** The existing link, or a new signed console link for this chat user. */
export async function issueLink(
  { store, config, now = Date.now }: IssueLinkDeps,
  who: Requester,
): Promise<IssuedLink> {
  const { generation, account } = await store.findByChatUser({
    teamId: who.teamId,
    userId: who.userId,
  })
  if (account) return { kind: 'linked', account }
  if (!config) return { kind: 'disabled' }
  return { kind: 'issued', url: signedUrl(config, 'link', now(), { ...who, generation }) }
}
