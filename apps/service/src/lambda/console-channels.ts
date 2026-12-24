import {
  listChannelDefaults,
  saveChannelDefaults,
  type ChannelDefaultsDeps,
} from '@learnn/collaboration'
import { isTelegramChat, type ConsoleUser } from '@learnn/shared'

type Answer = [status: number, body: unknown]

export async function channelsAnswer(
  deps: ChannelDefaultsDeps,
  actor: ConsoleUser,
): Promise<Answer> {
  const rows = await listChannelDefaults(deps, actor.id)
  return [
    200,
    {
      channels: rows.map(row => ({
        ...row,
        platform: isTelegramChat(row.channelId) ? 'Telegram' : 'Slack',
      })),
    },
  ]
}

/** The actor is the session's account, never taken from the body. */
export async function saveChannelAnswer(
  deps: ChannelDefaultsDeps,
  actor: ConsoleUser,
  body: unknown,
): Promise<Answer> {
  const outcome = await saveChannelDefaults(deps, actor.id, body)
  switch (outcome.status) {
    case 'saved':
      return [200, { status: 'saved' }]
    case 'admin-required':
      return [403, { error: 'channel_admin_required' }]
    case 'not-allowed':
      return [422, { error: 'not_allowed', allowed: outcome.allowed }]
    case 'unknown':
      return [404, { error: 'unknown' }]
  }
}
