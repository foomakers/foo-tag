import type { LocalCopy } from '../repository-workspace/local-copy.js'

/**
 * In-memory local copy for tests. Records reads and refreshes so a test can
 * assert that the up-to-date path performs no refresh (AC-1) and that a stale
 * copy is refreshed before reading (AC-2).
 */
export class InMemoryLocalCopy implements LocalCopy {
  readonly reads: string[] = []
  readonly refreshes: string[] = []

  constructor(
    private commit: string | null,
    private readonly files: Record<string, string> = {},
  ) {}

  recordedCommit(): string | null {
    return this.commit
  }

  async refresh(remoteHead: string): Promise<void> {
    this.refreshes.push(remoteHead)
    this.commit = remoteHead
  }

  async readFile(path: string): Promise<string> {
    this.reads.push(path)
    const content = this.files[path]
    if (content === undefined) throw new Error(`file not in local copy: ${path}`)
    return content
  }
}
