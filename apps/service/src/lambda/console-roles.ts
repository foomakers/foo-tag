import {
  can,
  changeRole,
  listUsers,
  type Role,
  type RoleChangeOutcome,
} from '@learnn/collaboration'
import type { CollaborationStore, ConsoleUser } from '@learnn/shared'

export interface RolesDeps {
  stores: Pick<CollaborationStore, 'orgRoles' | 'identityLinks' | 'allowlist'>
  /** Ids of the configured channels. */
  channels: string[]
}

type Answer = [status: number, body: unknown]

const ANSWERS: Record<RoleChangeOutcome, Answer> = {
  applied: [200, { status: 'applied' }],
  'org-admin-required': [403, { error: 'org_admin_required' }],
  'last-org-admin': [409, { error: 'last_org_admin' }],
  'link-required': [409, { error: 'link_required' }],
  unknown: [404, { error: 'unknown' }],
}

/** Telegram's workspace id is this literal; Slack's are team ids. */
export const platformOf = (teamId: string) => (teamId === 'telegram' ? 'Telegram' : 'Slack')

export async function usersAnswer(
  { stores, channels }: RolesDeps,
  actor: ConsoleUser,
): Promise<Answer> {
  if (!(await can(stores, actor.id, { action: 'roles' }))) return ANSWERS['org-admin-required']
  const users = await listUsers(stores, channels)
  return [
    200,
    {
      users: users.map(({ workspaces, ...user }) => ({
        ...user,
        platforms: [...new Set(workspaces.map(platformOf))],
      })),
      channels,
    },
  ]
}

function changeOf(body: unknown) {
  const { userId, role, channelId, action } = (body ?? {}) as Record<string, unknown>
  if (typeof userId !== 'string' || (action !== 'add' && action !== 'remove')) return undefined
  const change = (role: Role) => ({ targetId: userId, action, role }) as const
  if (role === 'org-admin') return change({ kind: role })
  if (role === 'channel-admin' && typeof channelId === 'string')
    return change({ kind: role, channelId })
  return undefined
}

/** The actor is the session's account: whatever the body says about it is ignored. */
export async function rolesAnswer(
  { stores, channels }: RolesDeps,
  actor: ConsoleUser,
  body: unknown,
): Promise<Answer> {
  const change = changeOf(body)
  if (!change) return [400, { error: 'invalid_change' }]
  return ANSWERS[await changeRole(stores, channels, { ...change, actorId: actor.id })]
}
