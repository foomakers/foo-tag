import {
  isTelegramChat,
  type AllowlistStore,
  type CollaborationStore,
  type ConsoleUser,
  type IdentityLink,
} from '@learnn/shared'
import { authorize, isAdmin } from './authorize.js'

export type RolesStores = Pick<CollaborationStore, 'orgRoles' | 'identityLinks' | 'allowlist'>

export type Permission =
  | { action: 'tune' | 'channel-defaults'; channelId: string }
  | { action: 'org-defaults' | 'roles' | 'keys' | 'link' }

export type Role = { kind: 'org-admin' } | { kind: 'channel-admin'; channelId: string }

/** `actorId` comes from the session, never from the request. Both ids are Google account ids. */
export interface RoleChange {
  actorId: string
  targetId: string
  action: 'add' | 'remove'
  role: Role
}

export type RoleChangeOutcome =
  | 'applied'
  | 'org-admin-required'
  | 'last-org-admin'
  | 'link-required'
  | 'unknown'

export interface UserRoles extends ConsoleUser {
  /** Workspaces where the account is linked to a chat user. */
  workspaces: string[]
  orgAdmin: boolean
  adminOf: string[]
}

/** The account's chat user on the channel's client; undefined when unlinked or not exactly one. */
export function chatUserIn(
  links: IdentityLink[],
  accountId: string,
  channelId: string,
): string | undefined {
  const found = links.filter(
    l => l.accountId === accountId && (l.user.teamId === 'telegram') === isTelegramChat(channelId),
  )
  return found.length === 1 ? found[0]?.user.userId : undefined
}

/** The one permission check of the console, on the roles stored now: call it on every request. */
export async function can(
  stores: RolesStores,
  accountId: string,
  permission: Permission,
): Promise<boolean> {
  if (await stores.orgRoles.isOrgAdmin(accountId)) return true
  if (!('channelId' in permission)) return false
  const { action, channelId } = permission
  const userId = chatUserIn(await stores.identityLinks.listLinks(), accountId, channelId)
  if (!userId) return false
  return (action === 'tune' ? authorize : isAdmin)(stores.allowlist, channelId, userId)
}

/** Every recorded account with its roles in the given channels. */
export async function listUsers(stores: RolesStores, channelIds: string[]): Promise<UserRoles[]> {
  const [accounts, orgAdmins, links, channels] = await Promise.all([
    stores.orgRoles.listAccounts(),
    stores.orgRoles.listOrgAdmins(),
    stores.identityLinks.listLinks(),
    Promise.all(channelIds.map(id => channelAdmins(stores.allowlist, id))),
  ])
  return accounts.map(account => ({
    ...account,
    workspaces: links.filter(l => l.accountId === account.id).map(l => l.user.teamId),
    orgAdmin: orgAdmins.includes(account.id),
    adminOf: channels
      .filter(c => c.admins.includes(chatUserIn(links, account.id, c.id) ?? ''))
      .map(c => c.id),
  }))
}

async function channelAdmins(allowlist: AllowlistStore, id: string) {
  const entries = await allowlist.list(id)
  return { id, admins: entries.filter(e => e.isAdmin).map(e => e.slackUserId) }
}

/** `channelIds` are the configured channels. The stores check the actor again in the write. */
export async function changeRole(
  stores: RolesStores,
  channelIds: string[],
  { role, ...change }: RoleChange,
): Promise<RoleChangeOutcome> {
  if (!(await can(stores, change.actorId, { action: 'roles' }))) return 'org-admin-required'
  const accounts = await stores.orgRoles.listAccounts()
  if (!accounts.some(a => a.id === change.targetId)) return 'unknown'
  if (role.kind === 'org-admin') return stores.orgRoles.changeOrgAdmin(change)
  const { channelId } = role
  if (!channelIds.includes(channelId)) return 'unknown'
  const links = await stores.identityLinks.listLinks()
  const targetId = chatUserIn(links, change.targetId, channelId)
  if (!targetId) return 'link-required'
  return stores.allowlist.changeGrantAsOrgAdmin({ ...change, channelId, targetId, grant: 'admin' })
}
