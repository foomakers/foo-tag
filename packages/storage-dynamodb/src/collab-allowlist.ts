import type {
  AllowlistEntry,
  AllowlistGrant,
  AllowlistStore,
  ChannelAdminChange,
  ChannelSeed,
  GrantChange,
} from '@learnn/shared'
import type { Item, Table, TxOp } from './client.js'
import { isOrgAdmin, orgAdminCheck } from './collab-org-roles.js'
import { P } from './keys.js'

const sk = (channelId: string, userId: string): string => `${channelId}#${userId}`
const column = (grant: AllowlistGrant): string => (grant === 'admin' ? 'isAdmin' : 'isAllowed')

const grantOp = (channelId: string, userId: string, grant: AllowlistGrant, on: boolean) => {
  const other = grant === 'admin' ? 'isAllowed' : 'isAdmin'
  return {
    update: { pk: P.allowlist, sk: sk(channelId, userId) },
    expr: `SET ${column(grant)} = :v, ${other} = if_not_exists(${other}, :f)`,
    values: { ':v': on, ':f': false },
  }
}

/** Drops the admin grant of the row as read, and the row itself when no other grant remains. */
function revokeAdminOp(channelId: string, userId: string, row: Item | undefined): TxOp {
  const key = { pk: P.allowlist, sk: sk(channelId, userId) }
  return row?.['isAllowed'] === true
    ? {
        update: key,
        expr: 'SET isAdmin = :f',
        cond: 'isAllowed = :t',
        values: { ':f': false, ':t': true },
      }
    : {
        del: key,
        cond: 'attribute_not_exists(pk) OR isAllowed = :f',
        values: { ':f': false },
      }
}

export class DynamoAllowlistStore implements AllowlistStore {
  constructor(private readonly t: Table) {}

  /** Marker + grants in ONE write: a concurrent or later seed finds the marker and writes nothing. */
  async seedFromConfig({ channelId, allowlist, admins }: ChannelSeed): Promise<void> {
    if (!allowlist.length && !admins.length) return
    const ids = [...new Set([...allowlist, ...admins])]
    const ops: TxOp[] = ids.map(id => ({
      update: { pk: P.allowlist, sk: sk(channelId, id) },
      expr: 'SET isAllowed = if_not_exists(isAllowed, :a), isAdmin = if_not_exists(isAdmin, :m)',
      values: { ':a': allowlist.includes(id), ':m': admins.includes(id) },
    }))
    await this.t.transact([
      { put: { pk: P.allowSeeds, sk: channelId }, cond: 'attribute_not_exists(pk)' },
      ...ops,
    ])
  }

  async list(channelId: string): Promise<AllowlistEntry[]> {
    return (await this.t.query(P.allowlist, `${channelId}#`)).map(i => ({
      slackUserId: i.sk.slice(channelId.length + 1),
      isAdmin: i['isAdmin'] === true,
    }))
  }

  async add(channelId: string, userId: string, grant: AllowlistGrant): Promise<void> {
    const { update, ...rest } = grantOp(channelId, userId, grant, true)
    await this.t.update(update.pk, update.sk, rest)
  }

  async remove(channelId: string, userId: string, grant: AllowlistGrant): Promise<void> {
    const { update, ...rest } = grantOp(channelId, userId, grant, false)
    await this.t.update(update.pk, update.sk, rest)
    await this.dropEmpty(channelId, userId)
  }

  /** Delete the row once no grant remains. */
  private async dropEmpty(channelId: string, userId: string): Promise<void> {
    await this.t.delete(P.allowlist, sk(channelId, userId), 'isAllowed = :f AND isAdmin = :f')
  }

  private lookup = (channelId: string, userId: string): Promise<Item | undefined> =>
    this.t.get(P.allowlist, sk(channelId, userId))

  isAllowed = async (channelId: string, userId: string): Promise<boolean> =>
    (await this.lookup(channelId, userId)) !== undefined

  isAdmin = async (channelId: string, userId: string): Promise<boolean> =>
    (await this.lookup(channelId, userId))?.['isAdmin'] === true

  async isAdminAnywhere(userId: string): Promise<boolean> {
    return (await this.t.query(P.allowlist)).some(
      i => i.sk.endsWith(`#${userId}`) && i['isAdmin'] === true,
    )
  }

  /** The operator's admin role is checked in the same write as the change. */
  async manageGrant(change: GrantChange): Promise<'applied' | 'admin-required'> {
    const { channelId, operatorId, targetId, action, grant } = change
    const op = grantOp(channelId, targetId, grant, action === 'add')
    const self = operatorId === targetId
    const ops: TxOp[] = self
      ? [{ ...op, cond: 'isAdmin = :t', values: { ...op.values, ':t': true } }]
      : [
          {
            check: { pk: P.allowlist, sk: sk(channelId, operatorId) },
            cond: 'isAdmin = :t',
            values: { ':t': true },
          },
          op,
        ]
    if (!(await this.t.transact(ops))) return 'admin-required'
    if (action === 'remove') await this.dropEmpty(channelId, targetId)
    return 'applied'
  }

  /** One transaction, removal of an emptied row included: a failure leaves the grant as it was. */
  async changeChannelAdmin(change: ChannelAdminChange): Promise<'applied' | 'org-admin-required'> {
    const { actorId, channelId, targetId, action } = change
    for (;;) {
      const op =
        action === 'add'
          ? grantOp(channelId, targetId, 'admin', true)
          : revokeAdminOp(channelId, targetId, await this.lookup(channelId, targetId))
      if (await this.t.transact([orgAdminCheck(actorId), op])) return 'applied'
      // Still org admin ⇒ the row changed after it was read: read it again.
      if (!(await isOrgAdmin(this.t, actorId))) return 'org-admin-required'
    }
  }
}
