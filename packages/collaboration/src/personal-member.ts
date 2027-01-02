import type { AllowlistStore, ChatUser, IdentityLinkStore } from '@learnn/shared'
import { authorize } from './authorize.js'

export interface PersonalMember {
  readonly user: ChatUser
  readonly channelId: string
  readonly accountId: string
}

export interface PersonalMemberStores {
  readonly allowlist: Pick<AllowlistStore, 'isAllowed'>
  readonly identityLinks: Pick<IdentityLinkStore, 'findByChatUser' | 'findByAccount'>
}

/** Returns the current link generation only when the account has exactly this owner. */
export async function verifiedPersonalMember(
  { allowlist, identityLinks }: PersonalMemberStores,
  { user, channelId, accountId }: PersonalMember,
): Promise<number | undefined> {
  try {
    const [allowed, identity, owner] = await Promise.all([
      authorize(allowlist, channelId, user.userId),
      identityLinks.findByChatUser(user),
      identityLinks.findByAccount(user.teamId, accountId),
    ])
    if (
      allowed &&
      identity.account?.id === accountId &&
      owner?.teamId === user.teamId &&
      owner.userId === user.userId
    )
      return identity.generation
  } catch {
    // A lookup outage fails closed.
  }
  return undefined
}
