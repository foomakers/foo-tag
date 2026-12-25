import type { Question, RaiseQuestion, ThreadKey, ThreadSettingsStore } from '@learnn/shared'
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

/**
 * Asks the requester (or a channel admin) to confirm `repo`, which `jobId` carries. `unsure`: the
 * name in the request that may be another repository.
 */
export function repositoryQuestion(
  { userId, ...thread }: ThreadKey & { userId: string },
  repo: string,
  unsure?: string,
): Omit<RaiseQuestion, 'expiresAt'> {
  return {
    ...thread,
    jobId: repo,
    requesterId: userId,
    action: REPOSITORY_ACTION,
    prompt: unsure ? presentRepositoryUnsure(unsure, repo) : presentRepositoryPrompt(repo),
    options: [REPOSITORY_CONFIRM, REPOSITORY_CANCEL],
  }
}

export interface RepositoryAnswerDeps {
  threads: Pick<ThreadSettingsStore, 'getThreadSettings' | 'setThreadSettings'>
  repositories: (channelId: string) => Promise<ChannelRepositories>
  /** The refusal with its fix, or undefined when the service reaches the repository. */
  access?: ((repo: string) => Promise<string | undefined>) | undefined
}

/** The answered question → the thread's text. Everything is checked again before it is set. */
export async function completeRepository(deps: RepositoryAnswerDeps, q: Question): Promise<string> {
  const repo = q.jobId
  if (q.chosenOption !== REPOSITORY_CONFIRM) return presentRepositoryDeclined()
  const { allowed } = await deps.repositories(q.channelId)
  if (!allowed.includes(repo)) return presentRepositoryNotAllowed(repo, allowed)
  const refusal = await deps.access?.(repo)
  if (refusal) return refusal
  if (await deps.threads.setThreadSettings(q, { repo }))
    return `${presentRepositorySelected(repo)} Send your request again to start.`
  const { repo: current = '' } = await deps.threads.getThreadSettings(q)
  return presentRepositoryLocked(current)
}
