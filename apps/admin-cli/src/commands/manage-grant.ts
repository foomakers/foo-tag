import { slackUserIdSchema } from '@learnn/shared'
import { z } from 'zod'
import type { CommandResult } from '../check.js'
import { slackAuthTest, type Deps, type Fetch } from '../probes.js'
import { operatorPorts } from '../ports.js'
import { openExistingDb, type Db } from '@learnn/storage-sqlite'

export const GRANT_USAGE = 'allowlist|admin add|remove <channel-id> <slack-user-id>'

const grantArgs = z.tuple([
  z.enum(['allowlist', 'admin']),
  z.enum(['add', 'remove']),
  z.string().regex(/^[CG][A-Z0-9]+$/),
  slackUserIdSchema,
])

const identity = z.object({
  ok: z.literal(true),
  team_id: z.string().regex(/^T[A-Z0-9]+$/),
  user_id: slackUserIdSchema,
  bot_id: z
    .string()
    .regex(/^B[A-Z0-9]+$/)
    .optional(),
})

export async function authenticate(userToken: string, botToken: string, fetch: Fetch) {
  const verify = async (token: string) => {
    const res = await slackAuthTest(token, fetch)
    return res.status === 200 ? identity.parse(await res.json()) : undefined
  }
  try {
    const [user, bot] = await Promise.all([verify(userToken), verify(botToken)])
    return user && !user.bot_id && bot?.bot_id && user.team_id === bot.team_id
      ? user.user_id
      : undefined
  } catch {
    // Transport errors and Slack responses may contain credentials.
    return undefined
  }
}

export async function grantCommand(
  argv: readonly string[],
  { env, fetch }: Deps,
): Promise<CommandResult> {
  const args = grantArgs.safeParse(argv)
  if (!args.success) return { code: 2, output: `usage: agent ${GRANT_USAGE}` }
  const [grant, action, channelId, targetId] = args.data
  const path = env['DB_PATH']
  const userToken = env['SLACK_USER_TOKEN']
  const botToken = env['SLACK_BOT_TOKEN']
  if (!path || !userToken || !botToken)
    return { code: 1, output: 'Set DB_PATH, SLACK_USER_TOKEN and SLACK_BOT_TOKEN.' }
  const operatorId = await authenticate(userToken, botToken, fetch)
  if (!operatorId) return { code: 1, output: 'Cannot verify a Slack user in the bot workspace.' }

  let db: Db | undefined
  try {
    db = openExistingDb(path)
    const change = { grant, action, channelId, targetId, operatorId }
    const result = await operatorPorts(db).allowlist.manageGrant(change)
    return result === 'admin-required'
      ? { code: 1, output: 'Only a channel admin can change access.' }
      : { code: 0, output: `Applied ${grant} ${action} for ${targetId} in ${channelId}.` }
  } catch {
    return { code: 1, output: 'Cannot update access. Check DB_PATH and the service database.' }
  } finally {
    db?.close()
  }
}
