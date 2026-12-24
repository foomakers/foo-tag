import { randomUUID } from 'node:crypto'
import type { GoogleAccount, IdentityLinkStore, LinkConfig } from '@learnn/shared'
import { mintLinkToken } from './link-token.js'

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

/** The existing link, or a new signed console link for this chat user; shared with #159. */
export async function issueLink(
  { store, config, now = Date.now }: IssueLinkDeps,
  who: { teamId: string; userId: string; channelId: string; threadTs: string },
): Promise<IssuedLink> {
  const { generation, account } = await store.findByChatUser({
    teamId: who.teamId,
    userId: who.userId,
  })
  if (account) return { kind: 'linked', account }
  if (!config) return { kind: 'disabled' }
  const token = mintLinkToken(config.signingKey, {
    ...who,
    tokenId: randomUUID(),
    generation,
    expiresAt: now() + config.ttlMs,
  })
  return { kind: 'issued', url: `${config.consoleUrl}/link#${token}` }
}
