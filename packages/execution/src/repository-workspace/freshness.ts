import type { GitHubReadApi, RepoRef } from '@learnn/connectors'
import type { LocalCopy } from './local-copy.js'

/**
 * The freshness of the local copy against the repository's remote head.
 * "Up to date" is defined as recorded-clone-commit == remote head (AC-3);
 * `unknown` is the input to the AC-4 fallback when the remote head cannot be
 * resolved (API down / rate-limited).
 */
export type Freshness =
  | { status: 'up-to-date'; remoteHead: string }
  | { status: 'stale'; remoteHead: string; recordedCommit: string }
  | { status: 'missing'; remoteHead: string }
  | { status: 'unknown' }

/**
 * Compare the local copy's recorded clone commit to the remote head resolved
 * via the GitHub API (Connectors). Performs no refresh/clone — comparison only.
 */
export async function checkFreshness(
  local: LocalCopy,
  github: GitHubReadApi,
  repo: RepoRef,
): Promise<Freshness> {
  const head = await github.getRemoteHead(repo, repo.branch)
  if (!head.ok) return { status: 'unknown' }
  const recorded = local.recordedCommit()
  if (recorded === null) return { status: 'missing', remoteHead: head.value }
  return recorded === head.value
    ? { status: 'up-to-date', remoteHead: head.value }
    : { status: 'stale', remoteHead: head.value, recordedCommit: recorded }
}
