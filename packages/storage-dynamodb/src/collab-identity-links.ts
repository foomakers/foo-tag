import {
  StorageError,
  type ChatIdentity,
  type ChatUser,
  type GoogleAccount,
  type IdentityLink,
  type IdentityLinkStore,
  type LinkAttempt,
  type LinkOutcome,
} from '@learnn/shared'
import type { Table } from './client.js'
import { P } from './keys.js'

const userKey = ({ teamId, userId }: ChatUser): string => `${teamId}#${userId}`
const MAX_CONFLICTS = 20

/** Only Get/Put/Update/Delete and transactions: no Query, so a narrow IAM role suffices. */
export class DynamoIdentityLinks implements IdentityLinkStore {
  constructor(private readonly t: Table) {}

  async findByChatUser(user: ChatUser): Promise<ChatIdentity> {
    const i = await this.t.get(P.identityUsers, userKey(user))
    const account = i?.['account'] as GoogleAccount | undefined
    return {
      generation: (i?.['generation'] as number | undefined) ?? 0,
      ...(account && { account }),
    }
  }

  async findByAccount(teamId: string, accountId: string): Promise<ChatUser | undefined> {
    const i = await this.t.get(P.identityAccounts, `${teamId}#${accountId}`)
    return i && { teamId, userId: i['userId'] as string }
  }

  async listLinks(): Promise<IdentityLink[]> {
    return (await this.t.query(P.identityAccounts)).map(i => {
      const at = i.sk.indexOf('#')
      return {
        accountId: i.sk.slice(at + 1),
        user: { teamId: i.sk.slice(0, at), userId: i['userId'] as string },
      }
    })
  }

  /** `ttl` (epoch seconds, rounded up) only lets DynamoDB clean up; expiry is checked on read. */
  async redeemToken(a: LinkAttempt, now: number): Promise<boolean> {
    if (a.expiresAt <= now) return false
    return this.t.put(
      {
        pk: P.identityRedeemed,
        sk: a.tokenId,
        user: a.user,
        generation: a.generation,
        account: a.account,
        expiresAt: a.expiresAt,
        ttl: Math.ceil(a.expiresAt / 1000),
      },
      'attribute_not_exists(pk)',
    )
  }

  async takeRedeemed(tokenId: string, now: number): Promise<LinkAttempt | undefined> {
    const i = await this.t.get(P.identityRedeemed, tokenId)
    if (!i || i['taken'] || (i['expiresAt'] as number) <= now) return undefined
    const won = await this.t.update(P.identityRedeemed, tokenId, {
      expr: 'REMOVE #a SET taken = :t',
      cond: 'attribute_not_exists(taken)',
      names: { '#a': 'account' },
      values: { ':t': true },
    })
    return (
      won && {
        tokenId,
        user: i['user'] as ChatUser,
        generation: i['generation'] as number,
        account: i['account'] as GoogleAccount,
        expiresAt: i['expiresAt'] as number,
      }
    )
  }

  async link({
    user,
    generation,
    account,
  }: Pick<LinkAttempt, 'user' | 'generation' | 'account'>): Promise<LinkOutcome> {
    for (let n = 0; ; n++) {
      try {
        const won = await this.t.transact([
          {
            put: { pk: P.identityUsers, sk: userKey(user), generation, account },
            cond: '(attribute_not_exists(pk) AND :g = :zero) OR (generation = :g AND attribute_not_exists(#a))',
            names: { '#a': 'account' },
            values: { ':g': generation, ':zero': 0 },
          },
          {
            put: {
              pk: P.identityAccounts,
              sk: `${user.teamId}#${account.id}`,
              userId: user.userId,
            },
            cond: 'attribute_not_exists(pk)',
          },
        ])
        if (won) return 'linked'
        const now = await this.findByChatUser(user)
        if (now.generation !== generation) return 'stale'
        return now.account ? 'chat-user-linked' : 'account-linked'
      } catch (e) {
        if (!(e instanceof StorageError && e.transient) || n >= MAX_CONFLICTS) throw e
      }
    }
  }

  async unlink(user: ChatUser, generation: number): Promise<'unlinked' | 'stale'> {
    for (let n = 0; ; n++) {
      const { generation: current, account } = await this.findByChatUser(user)
      if (current !== generation || !account) return 'stale'
      try {
        const won = await this.t.transact([
          {
            put: { pk: P.identityUsers, sk: userKey(user), generation: generation + 1 },
            cond: 'generation = :g AND #a.id = :id',
            names: { '#a': 'account' },
            values: { ':g': generation, ':id': account.id },
          },
          { del: { pk: P.identityAccounts, sk: `${user.teamId}#${account.id}` } },
        ])
        // A lost condition means the generation moved on: nothing left to unlink.
        return won ? 'unlinked' : 'stale'
      } catch (e) {
        if (!(e instanceof StorageError && e.transient) || n >= MAX_CONFLICTS) throw e
      }
    }
  }
}
