import type {
  ChannelMessage,
  InputStore,
  Question,
  RaiseQuestion,
  ThreadKey,
  ThreadSettingsStore,
} from '@learnn/shared'
import {
  presentRepositoryDeclined,
  presentRepositoryLocked,
  presentRepositoryNotAllowed,
  presentRepositoryPrompt,
  presentRepositorySelected,
  presentRepositoryUnsure,
} from './present.js'
import type { ChannelRepositories } from './repository.js'

export const REPOSITORY_ACTION = 'select-repository'
export const REPOSITORY_CONFIRM = 'Use it'
export const REPOSITORY_CANCEL = 'No'

export const isRepositoryQuestion = ({ action }: Pick<Question, 'action'>): boolean =>
  action.split(':')[0] === REPOSITORY_ACTION

/**
 * Asks the requester (or a channel admin) to confirm `repo`, which `jobId` carries; `action` carries
 * the message `ts` of the request it holds. `unsure`: the name in the request that may be another
 * repository.
 */
export function repositoryQuestion(
  { userId, ts, ...thread }: ThreadKey & { userId: string; ts: string },
  repo: string,
  unsure?: string,
): Omit<RaiseQuestion, 'expiresAt'> {
  return {
    ...thread,
    jobId: repo,
    requesterId: userId,
    action: `${REPOSITORY_ACTION}:${ts}`,
    prompt: unsure ? presentRepositoryUnsure(unsure, repo) : presentRepositoryPrompt(repo),
    options: [REPOSITORY_CONFIRM, REPOSITORY_CANCEL],
  }
}

export interface RepositoryAnswerDeps {
  threads: Pick<ThreadSettingsStore, 'getThreadSettings' | 'setThreadSettings'>
  inputs: Pick<InputStore, 'findByMessageTs' | 'remove'>
  repositories: (channelId: string) => Promise<ChannelRepositories>
  /** The refusal with its fix, or undefined when the service reaches the repository. */
  access?: ((repo: string) => Promise<string | undefined>) | undefined
}

/**
 * The request a question held, from the store: any process can run it. It is withdrawn and gets a
 * new event id, so it runs once. Undefined when its author deleted it.
 */
async function takeRequest(
  { inputs }: RepositoryAnswerDeps,
  { teamId, channelId, threadTs, action }: Question,
): Promise<ChannelMessage | undefined> {
  const ts = action.slice(REPOSITORY_ACTION.length + 1)
  const thread = { teamId, channelId, threadTs }
  const held = await inputs.findByMessageTs({ ...thread, messageTs: ts })
  if (!held?.authorId) return undefined
  const { authorId: userId, eventId, text, addressed, attachmentNoticePending } = held
  if ((await inputs.remove({ ...thread, messageTs: ts, userId })) === 'unknown') return undefined
  return {
    ...{ ...thread, ts, userId, text },
    eventId: `${eventId}:confirmed`,
    repositoryConfirmed: true,
    ...(addressed !== undefined && { addressed }),
    ...(attachmentNoticePending && { hasAttachments: true }),
  }
}

/**
 * The answered question → the thread's text, and the held request to run now. Everything is checked
 * again before it is set.
 */
export async function completeRepository(
  deps: RepositoryAnswerDeps,
  q: Question,
): Promise<{ text: string; request?: ChannelMessage | undefined }> {
  const repo = q.jobId
  if (q.chosenOption !== REPOSITORY_CONFIRM) return { text: presentRepositoryDeclined() }
  const { allowed } = await deps.repositories(q.channelId)
  if (!allowed.includes(repo)) return { text: presentRepositoryNotAllowed(repo, allowed) }
  const refusal = await deps.access?.(repo)
  if (refusal) return { text: refusal }
  if (!(await deps.threads.setThreadSettings(q, { repo }))) {
    const { repo: current = '' } = await deps.threads.getThreadSettings(q)
    if (current !== repo) return { text: presentRepositoryLocked(current) }
  }
  const request = await takeRequest(deps, q)
  const text = presentRepositorySelected(repo)
  return request ? { text, request } : { text: `${text} Send your request again to start.` }
}
