import {
  readTune,
  requestTune,
  type TuneDenied,
  type TuneDeps,
  type TuneSave,
} from '@learnn/collaboration'
import type { ConsoleUser, ThreadKey } from '@learnn/shared'
import { repositoryRefused } from './console-channels.js'
import { conversationGroup, type Queue } from './queue.js'

type Answer = [status: number, body: unknown]

const denied = (access: TuneDenied): Answer =>
  access.status === 'unlinked'
    ? [409, { error: 'link_required', linkUrl: access.linkUrl }]
    : [403, { error: 'refused' }]

/** Only the token and the values are read from the body: the thread is the token's. */
function tuneRequest(body: unknown): { token: string; values: unknown } {
  const { token, values } = (body ?? {}) as Record<string, unknown>
  return { token: typeof token === 'string' ? token : '', values }
}

export async function tuneViewAnswer(
  deps: TuneDeps,
  user: ConsoleUser,
  body: unknown,
): Promise<Answer> {
  const view = await readTune(deps, tuneRequest(body).token, user.id)
  if (view.status !== 'ok') return denied(view)
  const { settings, defaults, allowed, repository, locked } = view
  const shown = { settings, defaults, allowed }
  return [200, { ...shown, ...(repository && { repository }), ...(locked && { locked }) }]
}

/** The worker applies the save, in the order of its thread. */
export async function tuneSaveAnswer(
  deps: TuneDeps,
  queue: Queue,
  user: ConsoleUser,
  body: unknown,
): Promise<Answer> {
  const { token, values } = tuneRequest(body)
  const handOff = (save: TuneSave, thread: ThreadKey) =>
    queue.send({
      message: { kind: 'tune', save },
      groupId: conversationGroup({ ...thread, ts: thread.threadTs }),
      deduplicationId: `tune-${save.id}`,
    })
  const result = await requestTune({ ...deps, handOff }, token, user.id, values)
  if (result.status === 'sent') return [200, { status: 'sent' }]
  if (result.status === 'invalid') return [422, { error: 'invalid_value', allowed: result.allowed }]
  if (result.status === 'sandbox-locked')
    return [422, { error: 'sandbox_locked', locked: result.locked }]
  if (result.status === 'repository-locked')
    return [422, { error: 'repository_locked', repo: result.repo }]
  if (result.status === 'repository-refused') return repositoryRefused(result)
  return denied(result)
}
