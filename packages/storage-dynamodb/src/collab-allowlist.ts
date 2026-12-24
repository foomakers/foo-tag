import type {
  AllowlistEntry,
  AllowlistGrant,
  AllowlistStore,
  ChannelSeed,
  GrantChange,
  OrgGrantChange,
} from '@learnn/shared'
import type { Item, Table, TxOp } from './client.js'
import { isOrgAdmin, orgAdminCheck } from './collab-org-roles.js'
import { P } from './keys.js'

const sk = (channelId: string, userId: string): string => `${channelId}#${userId}`
const column = (grant: AllowlistGrant): string => (grant === 'admin' ? 'isAdmin' : 'isAllowed')

const otherColumn = (grant: AllowlistGrant): string => (grant === 'admin' ? 'isAllowed' : 'isAdmin')

const grantOp = (channelId: string, userId: string, grant: AllowlistGrant): TxOp => {
  const other = otherColumn(grant)
  return {
    update: { pk: P.allowlist, sk: sk(channelId, userId) },
    expr: `SET ${column(grant)} = :v, ${other} = if_not_exists(${other}, :f)`,
    values: { ':v': true, ':f': false },
  }
}

/** Drops the grant of the row as read, and the row itself when no other grant remains. */
function revokeOp(
  channelId: string,
  userId: string,
  grant: AllowlistGrant,
  row: Item | undefined,
): TxOp {
  const key = { pk: P.allowlist, sk: sk(channelId, userId) }
  const other = otherColumn(grant)
  return row?.[other] === true
    ? {
        update: key,
        expr: `SET ${column(grant)} = :f`,
        cond: `${other} = :t`,
        values: { ':f': false, ':t': true },
      }
    : {
        del: key,
        cond: `attribute_not_exists(pk) OR ${other} = :f`,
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
    await this.change({ channelId, targetId: userId, grant, action: 'add' })
  }

  async remove(channelId: string, userId: string, grant: AllowlistGrant): Promise<void> {
    await this.change({ channelId, targetId: userId, grant, action: 'remove' })
  }

  /**
   * One transaction, removal of an emptied row included: a failure leaves the grant as it was.
   * False when `actor` no longer passes its check, made in the same write.
   */
  private async change(
    { channelId, targetId, grant, action }: Omit<GrantChange, 'operatorId'>,
    actor?: { guard: (op: TxOp) => TxOp[]; holds: () => Promise<boolean> },
  ): Promise<boolean> {
    for (;;) {
      const op =
        action === 'add'
          ? grantOp(channelId, targetId, grant)
          : revokeOp(channelId, targetId, grant, await this.lookup(channelId, targetId))
      if (await this.t.transact(actor ? actor.guard(op) : [op])) return true
      // The actor still holds ⇒ the row changed after it was read: read it again.
      if (actor && !(await actor.holds())) return false
    }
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
    const { channelId, operatorId, targetId } = change
    const cond = 'isAdmin = :t'
    const check: TxOp = {
      check: { pk: P.allowlist, sk: sk(channelId, operatorId) },
      cond,
      values: { ':t': true },
    }
    // One transaction cannot name an item twice: on their own row the check joins the change.
    const onSelf = (op: TxOp): TxOp => ({
      ...op,
      cond: op.cond ? `(${op.cond}) AND ${cond}` : cond,
      values: { ...op.values, ':t': true },
    })
    const applied = await this.change(change, {
      guard: op => (operatorId === targetId ? [onSelf(op)] : [check, op]),
      holds: () => this.isAdmin(channelId, operatorId),
    })
    return applied ? 'applied' : 'admin-required'
  }

  async changeGrantAsOrgAdmin(change: OrgGrantChange): Promise<'applied' | 'org-admin-required'> {
    const applied = await this.change(change, {
      guard: op => [orgAdminCheck(change.actorId), op],
      holds: () => isOrgAdmin(this.t, change.actorId),
    })
    return applied ? 'applied' : 'org-admin-required'
  }
}
