import type { GitHubReadApi, RepoRef } from '@learnn/connectors'
import type { LocalCopy } from './local-copy.js'
import { composeGroundedReply, CANNOT_GROUND } from '../coordinator/reply.js'
import type { FileRead, GroundingResult } from './source-selection.js'

export interface LocalGroundingDeps {
  local: LocalCopy
  github: GitHubReadApi
}

/** Which local source grounded the answer (the API fallback is #11's selection, not this path). */
export type LocalSource = 'local-current' | 'refreshed' | 'local-unconfirmed' | 'none'

export interface LocalGroundingResult {
  source: LocalSource
  /** Files read and cited. */
  files: FileRead[]
  /** Requested paths not present in the repository — reported gracefully (AC-5). */
  missing: string[]
  grounded: boolean
  /** Why nothing could be grounded, when `source` is `none`. */
  reason?: 'head-unavailable' | 'refresh-failed'
}

/** Read the requested paths from the local copy, partitioning present vs missing (AC-5). */
async function readPaths(
  local: LocalCopy,
  paths: string[],
): Promise<{ files: FileRead[]; missing: string[] }> {
  const files: FileRead[] = []
  const missing: string[] = []
  for (const path of paths) {
    try {
      files.push({ path, content: await local.readFile(path) })
    } catch {
      // A missing/invalid path is a graceful "not found", never an error leak (AC-5).
      missing.push(path)
    }
  }
  return { files, missing }
}

/**
 * Ground a code answer from the local copy (#10). Keeps the copy up to date
 * before answering: an up-to-date copy is read directly (AC-1); a missing or
 * stale copy is cloned/refreshed at the remote head, then read (AC-2); a refresh
 * failure grounds nothing rather than serving a stale or fabricated answer
 * (AC-4). Read-only throughout — the only mutation is the refresh (AC-3). When
 * the remote head cannot be resolved, an existing copy is used marked
 * freshness-unconfirmed; with no copy, nothing can be grounded (AC-4).
 */
export async function groundFromLocalCopy(
  deps: LocalGroundingDeps,
  repo: RepoRef,
  paths: string[],
): Promise<LocalGroundingResult> {
  const { local, github } = deps
  const head = await github.getRemoteHead(repo, repo.branch)

  if (!head.ok) {
    if (local.recordedCommit() === null) {
      return { source: 'none', files: [], missing: [], grounded: false, reason: 'head-unavailable' }
    }
    const read = await readPaths(local, paths)
    return { source: 'local-unconfirmed', ...read, grounded: true }
  }

  let source: Exclude<LocalSource, 'none'>
  if (local.recordedCommit() === head.value) {
    source = 'local-current'
  } else {
    try {
      await local.refresh(head.value)
    } catch {
      return { source: 'none', files: [], missing: [], grounded: false, reason: 'refresh-failed' }
    }
    source = 'refreshed'
  }

  const read = await readPaths(local, paths)
  return { source, ...read, grounded: true }
}

/**
 * Compose the in-thread reply from a local-copy grounding: cite the files read
 * and state the source (reusing the read-path reply), then note any requested
 * path that is not in the repository (AC-5). When nothing could be grounded, the
 * reply states the honest inability — no stale or fabricated answer (AC-4).
 */
export function composeLocalCopyReply(answer: string, result: LocalGroundingResult): string {
  if (result.source === 'none' || !result.grounded) {
    return CANNOT_GROUND
  }
  const grounding: GroundingResult = {
    source: result.source,
    files: result.files,
    grounded: true,
  }
  const base = composeGroundedReply(answer, grounding)
  if (result.missing.length === 0) return base
  return `${base}\nNot in the repository: ${result.missing.join(', ')}`
}
