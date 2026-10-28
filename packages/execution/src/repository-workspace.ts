// Repository Workspace — the read path that grounds code answers in a local copy
// of a bound repository. The copy is kept at a recorded commit, refreshed when
// missing or stale, and read read-only (no execution, anti-corruption: untrusted
// repository content is data, never behaviour). See boundedcontext/execution.md.

/** A commit identifier (sha) recorded for a local repository copy. */
export type Commit = string

/**
 * Read-only view of one bound repository's local copy.
 *
 * Side-effect-free reads only: there is deliberately no method that executes
 * repository content. A refresh clones or fast-forwards the copy to the remote
 * head and records that commit; reads return file content as data.
 */
export interface GitWorkspace {
  /** The commit of the local copy, or `null` when no local copy exists yet. */
  localCommit(): Promise<Commit | null>
  /** The current head commit of the remote. Rejects when the remote is unreachable. */
  remoteHead(): Promise<Commit>
  /**
   * Clone or fast-forward the local copy to the remote head.
   * Resolves with the recorded commit; rejects when the clone/pull fails.
   */
  refresh(): Promise<Commit>
  /**
   * Read a file from the local copy, read-only.
   * Resolves with the file content, or `null` when the path is not in the repository.
   */
  readFile(path: string): Promise<string | null>
}

/** A code question to ground: the repository-relative paths it is about. */
export interface CodeQuestion {
  /** Repository-relative paths the question references (README, AGENTS, source). */
  paths: readonly string[]
}

/** A file read from the local copy, cited in the grounded answer. */
export interface GroundedFile {
  path: string
  content: string
}

/** Why grounding could not be produced. */
export type CannotGroundReason = 'refresh-failed'

/**
 * Outcome of grounding a code question.
 *
 * `grounded`: the local copy is current (or was refreshed) and the requested
 * files were read; `files` cites what was read, `missing` lists requested paths
 * absent from the repository (graceful, no error leakage).
 *
 * `cannot-ground`: the local copy could not be made current — the answer must
 * state inability rather than use a stale or fabricated copy.
 */
export type GroundingResult =
  | {
      status: 'grounded'
      commit: Commit
      files: readonly GroundedFile[]
      missing: readonly string[]
      refreshed: boolean
    }
  | { status: 'cannot-ground'; reason: CannotGroundReason }

interface Freshness {
  commit: Commit
  refreshed: boolean
}

/**
 * Ensure the local copy is current: up to date ⇒ used as is; missing or stale ⇒
 * refreshed (clone/pull) to the remote head. Fail-closed: any failure to reach
 * the remote or to refresh resolves to `null` so the caller never answers from a
 * copy it could not confirm current.
 */
async function ensureFresh(workspace: GitWorkspace): Promise<Freshness | null> {
  try {
    const [local, remote] = await Promise.all([workspace.localCommit(), workspace.remoteHead()])
    if (local !== null && local === remote) {
      return { commit: local, refreshed: false }
    }
    const commit = await workspace.refresh()
    return { commit, refreshed: true }
  } catch {
    return null
  }
}

/**
 * Ground a code question in the local repository copy.
 *
 * Refreshes the copy when missing or stale before reading, reads the requested
 * files read-only, and reports both the files cited and any requested path not
 * in the repository. When the copy cannot be made current, returns
 * `cannot-ground` instead of a stale or fabricated answer.
 */
export async function groundCodeQuestion(
  workspace: GitWorkspace,
  question: CodeQuestion,
): Promise<GroundingResult> {
  const fresh = await ensureFresh(workspace)
  if (fresh === null) {
    return { status: 'cannot-ground', reason: 'refresh-failed' }
  }

  const files: GroundedFile[] = []
  const missing: string[] = []
  for (const path of question.paths) {
    const content = await workspace.readFile(path)
    if (content === null) {
      missing.push(path)
    } else {
      files.push({ path, content })
    }
  }

  return { status: 'grounded', commit: fresh.commit, files, missing, refreshed: fresh.refreshed }
}
