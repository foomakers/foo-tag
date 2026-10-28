/**
 * The coordinator's local copy of a repository — managed by #10's clone/refresh/
 * read path. This story consumes it as a read seam (plus the #10 refresh), it
 * does not re-implement the clone mechanism.
 *
 * Read-only toward any external tool (AC-5): the only mutation is `refresh`,
 * which updates the local copy from the remote head.
 */
export interface LocalCopy {
  /** The commit the local copy was last cloned/refreshed at, or `null` when absent. */
  recordedCommit(): string | null
  /** Refresh the local copy to the given remote head (per #10). */
  refresh(remoteHead: string): Promise<void>
  /** Read a file from the local copy. */
  readFile(path: string): Promise<string>
}
