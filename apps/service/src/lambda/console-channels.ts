import {
  listChannelDefaults,
  saveChannelDefaults,
  type ChannelDefaultsDeps,
  type RepositoryProblem,
} from '@learnn/collaboration'
import { isTelegramChat, type ConsoleUser } from '@learnn/shared'

type Answer = [status: number, body: unknown]

/** The repository the service cannot reach, with what the page needs to word the fix. */
export function repositoryRefused(refused: { repo: string } & RepositoryProblem): Answer {
  const { repo, problem } = refused
  const fix = refused.problem === 'app-missing' && {
    cause: refused.cause,
    installUrl: refused.installUrl,
  }
  return [422, { error: 'repository_refused', repo, problem, ...fix }]
}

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
    case 'invalid-repository':
      return [422, { error: 'invalid_repository', repo: outcome.repo }]
    case 'repository-refused':
      return repositoryRefused(outcome)
    case 'unknown':
      return [404, { error: 'unknown' }]
  }
}
