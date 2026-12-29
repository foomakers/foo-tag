import type { ConsoleUser, GoogleAccount, OrgAdminChange, OrgRoleStore } from '@learnn/shared'
import type { Table, TxOp } from './client.js'
import { P } from './keys.js'

/** The one item: `admins` (account ids) and `seeds` (emails not claimed yet). The seed creates it. */
const SK = 'ORG'

/** Transaction guard: the actor is org admin at write time. */
export const orgAdminCheck = (actorId: string): TxOp => ({
  check: { pk: P.orgRoles, sk: SK },
  cond: 'contains(admins, :actor)',
  values: { ':actor': actorId },
})

const orgAdmins = async (t: Table): Promise<string[]> => {
  const item = await t.get(P.orgRoles, SK)
  return [...((item?.['admins'] as Set<string> | undefined) ?? [])].sort()
}

export const isOrgAdmin = async (t: Table, accountId: string): Promise<boolean> =>
  (await orgAdmins(t)).includes(accountId)

export class DynamoOrgRoles implements OrgRoleStore {
  constructor(private readonly t: Table) {}

  async listAccounts(): Promise<ConsoleUser[]> {
    return (await this.t.query(P.consoleUsers)).map(u => ({
      id: u.sk,
      email: u['email'] as string,
      name: u['name'] as string,
    }))
  }

  listOrgAdmins = (): Promise<string[]> => orgAdmins(this.t)

  isOrgAdmin = (accountId: string): Promise<boolean> => isOrgAdmin(this.t, accountId)

  /** Every org admin is in one item, so one condition covers the actor and the last admin. */
  async changeOrgAdmin({ actorId, targetId, action }: OrgAdminChange) {
    const target = { ':target': new Set([targetId]), ':actor': actorId }
    const change =
      action === 'add'
        ? { expr: 'ADD admins :target', cond: 'contains(admins, :actor)', values: target }
        : {
            expr: 'DELETE admins :target',
            cond: 'contains(admins, :actor) AND (size(admins) > :one OR NOT contains(admins, :id))',
            values: { ...target, ':one': 1, ':id': targetId },
          }
    if (await this.t.update(P.orgRoles, SK, change)) return 'applied'
    return (await this.isOrgAdmin(actorId)) ? 'last-org-admin' : 'org-admin-required'
  }

  async seedOrgAdmins(emails: readonly string[]): Promise<void> {
    if (!emails.length) return
    await this.t.update(P.orgRoles, SK, {
      expr: 'SET seeds = :emails',
      cond: 'attribute_not_exists(pk)',
      values: { ':emails': new Set(emails) },
    })
  }

  async claimSeed({ id, email }: GoogleAccount): Promise<void> {
    const seed = email.toLowerCase()
    await this.t.update(P.orgRoles, SK, {
      expr: 'ADD admins :id DELETE seeds :seed',
      cond: 'contains(seeds, :email)',
      values: { ':id': new Set([id]), ':seed': new Set([seed]), ':email': seed },
    })
  }
}
