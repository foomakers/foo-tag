import {
  isTelegramChat,
  slackUserIdSchema,
  telegramUserIdSchema,
  type ConfigStore,
} from '@learnn/shared'
import { chatUserIn, type RolesStores } from './roles.js'

export interface ChannelAccessDeps {
  roles: RolesStores
  bindings: Pick<ConfigStore, 'getBinding'>
  logger: { info(entry: object, message: string): void }
}

export type ChannelAccessOutcome =
  | 'applied'
  | 'admin-required'
  | 'unknown'
  | 'invalid-user'
  | 'invalid-change'

export interface AccessEntry {
  /** Chat user id. */
  id: string
  /** Of the linked account, if any. */
  name?: string
}

export interface ChannelAccess {
  admins: AccessEntry[]
  /** Allowed without being admin. */
  allowlist: AccessEntry[]
}

/** The store checks the role in the write itself: org admin, else admin of this channel. */
async function applyChange(
  { orgRoles, identityLinks, allowlist }: RolesStores,
  actorId: string,
  entry: { channelId: string; targetId: string; action: 'add' | 'remove' },
): Promise<'applied' | 'admin-required'> {
  const change = { ...entry, grant: 'allowlist' } as const
  if (await orgRoles.isOrgAdmin(actorId)) {
    const outcome = await allowlist.changeGrantAsOrgAdmin({ ...change, actorId })
    return outcome === 'applied' ? outcome : 'admin-required'
  }
  const operatorId = chatUserIn(await identityLinks.listLinks(), actorId, entry.channelId)
  return operatorId ? allowlist.manageGrant({ ...change, operatorId }) : 'admin-required'
}

/** Adds or removes one chat user; `actorId` is the session's account, `change` the request. */
export async function changeChannelAccess(
  { roles, bindings, logger }: ChannelAccessDeps,
  actorId: string,
  change: unknown,
): Promise<ChannelAccessOutcome> {
  const { channelId, userId, action } = (change ?? {}) as Record<string, unknown>
  if (typeof channelId !== 'string' || !(await bindings.getBinding(channelId))) return 'unknown'
  if (action !== 'add' && action !== 'remove') return 'invalid-change'
  const schema = isTelegramChat(channelId) ? telegramUserIdSchema : slackUserIdSchema
  const { data: targetId } = schema.safeParse(userId)
  if (!targetId) return 'invalid-user'
  const outcome = await applyChange(roles, actorId, { channelId, targetId, action })
  if (outcome === 'applied')
    logger.info(
      { actor: actorId, channel: channelId, action, target: targetId },
      'channel access changed',
    )
  return outcome
}

/** Who may use the bot in each channel, by channel id. */
export async function channelAccess(
  { orgRoles, identityLinks, allowlist }: RolesStores,
  channelIds: string[],
): Promise<Map<string, ChannelAccess>> {
  const [accounts, links, lists] = await Promise.all([
    orgRoles.listAccounts(),
    identityLinks.listLinks(),
    Promise.all(channelIds.map(id => allowlist.list(id))),
  ])
  const nameOf = (channelId: string, userId: string) => {
    const link = links.find(
      ({ user }) =>
        user.userId === userId && (user.teamId === 'telegram') === isTelegramChat(channelId),
    )
    return accounts.find(a => a.id === link?.accountId)?.name
  }
  return new Map(
    channelIds.map((channelId, i) => {
      const entries = (lists[i] ?? []).map(({ slackUserId: id, isAdmin }) => {
        const name = nameOf(channelId, id)
        return { isAdmin, entry: { id, ...(name && { name }) } }
      })
      const pick = (admin: boolean) => entries.filter(e => e.isAdmin === admin).map(e => e.entry)
      return [channelId, { admins: pick(true), allowlist: pick(false) }]
    }),
  )
}
