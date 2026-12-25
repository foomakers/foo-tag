import type { ThreadSettings, TuneValues } from '@learnn/shared'
import type { ChannelRepositories, RepositoryCheck, RepositoryProblem } from './repository.js'
import type { Resolved } from './thread-settings.js'

export interface TuneRepository {
  /** `null` is the channel default, `''` none. */
  value: string | null
  defaultRepo?: string | undefined
  allowed: readonly string[]
  /** The sandbox exists: the thread keeps `value`. */
  locked: boolean
}

type Saved = Pick<ThreadSettings, 'repo' | 'repoLocked'>
type Requested = TuneValues['repo']

/** What Tune shows; undefined when the thread has no repository to choose. */
export function tuneRepository(
  { allowed, defaultRepo }: ChannelRepositories,
  { repo, repoLocked }: Saved,
): TuneRepository | undefined {
  const locked = !!repoLocked
  if (!allowed.length && !locked) return undefined
  const kept = repo !== undefined && (locked || repo === '' || allowed.includes(repo))
  return { value: kept ? repo : null, allowed, locked, ...(defaultRepo && { defaultRepo }) }
}

export type TuneRepositoryRefusal =
  | { status: 'repository-locked'; repo: string }
  | { status: 'repository-not-allowed' }
  | ({ status: 'repository-refused'; repo: string } & RepositoryProblem)

/** The requested change of repository, if any, or why it is refused. */
export async function checkTuneRepository(
  channel: ChannelRepositories,
  saved: Saved,
  requested: Requested,
  access?: RepositoryCheck,
): Promise<TuneRepositoryRefusal | undefined> {
  if (!changes(saved, requested)) return undefined
  if (saved.repoLocked) return { status: 'repository-locked', repo: saved.repo ?? '' }
  if (!requested) return undefined
  if (!channel.allowed.includes(requested)) return { status: 'repository-not-allowed' }
  const problem = await access?.(requested)
  return problem && { status: 'repository-refused', repo: requested, ...problem }
}

const changes = ({ repo }: Saved, requested: Requested) =>
  requested !== undefined && (requested ?? undefined) !== repo

/** The change as the thread's note words it, and the patch that makes it. */
export function repositoryChange(
  { allowed, defaultRepo = '' }: ChannelRepositories,
  saved: Saved,
  requested: Requested,
): { from: Resolved<string>; to: Resolved<string>; repo: string | undefined } | undefined {
  if (!changes(saved, requested)) return undefined
  const effective = (repo: string | undefined): Resolved<string> =>
    repo === '' || (repo && allowed.includes(repo))
      ? { value: repo, level: 'thread' }
      : { value: defaultRepo, level: 'channel' }
  const repo = requested ?? undefined
  return { from: effective(saved.repo), to: effective(repo), repo }
}
