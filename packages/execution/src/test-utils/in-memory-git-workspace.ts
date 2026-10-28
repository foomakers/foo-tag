import type { Commit, GitWorkspace } from '../repository-workspace.js'

export interface InMemoryGitWorkspaceOptions {
  /** The commit at the remote head. */
  remoteHead: Commit
  /** The commit of the local copy; omit or `null` when no copy exists yet. */
  localCommit?: Commit | null
  /** Repository file contents at the remote head, keyed by repository-relative path. */
  files?: Record<string, string>
  /** Inject a remote-unreachable failure for `remoteHead`. */
  failRemoteHead?: boolean
  /** Inject a clone/pull failure for `refresh`. */
  failRefresh?: boolean
}

/**
 * In-memory {@link GitWorkspace} for tests — same interface as the real copy,
 * passed in by construction. Materialises files on refresh, records reads and
 * refresh count, and injects failures at the remote/refresh boundary. There is
 * no execution path, mirroring the read-only contract.
 */
export class InMemoryGitWorkspace implements GitWorkspace {
  private current: Commit | null
  private readonly head: Commit
  private readonly contents: ReadonlyMap<string, string>
  private readonly failRemoteHead: boolean
  private readonly failRefresh: boolean

  /** Number of times `refresh` was invoked (asserts "refresh only when needed"). */
  refreshCount = 0
  /** Paths passed to `readFile`, in order (asserts reads are read-only). */
  readonly readPaths: string[] = []

  constructor(options: InMemoryGitWorkspaceOptions) {
    this.head = options.remoteHead
    this.current = options.localCommit ?? null
    this.contents = new Map(Object.entries(options.files ?? {}))
    this.failRemoteHead = options.failRemoteHead ?? false
    this.failRefresh = options.failRefresh ?? false
  }

  async localCommit(): Promise<Commit | null> {
    return this.current
  }

  async remoteHead(): Promise<Commit> {
    if (this.failRemoteHead) {
      throw new Error('remote unreachable')
    }
    return this.head
  }

  async refresh(): Promise<Commit> {
    this.refreshCount += 1
    if (this.failRefresh) {
      throw new Error('clone/pull failed')
    }
    this.current = this.head
    return this.current
  }

  async readFile(path: string): Promise<string | null> {
    this.readPaths.push(path)
    if (this.current === null) {
      return null
    }
    return this.contents.get(path) ?? null
  }
}
