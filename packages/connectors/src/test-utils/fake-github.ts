import type { ConnectorRead, GitHubReadApi, RepoRef } from '../github.js'

export interface FakeGitHubBehavior {
  /** Remote head SHA, or `'unavailable'` to simulate an API error/rate-limit. */
  head: string | 'unavailable'
  /** Readable files by path; a missing path reads as `unavailable`. */
  files?: Record<string, string>
}

/**
 * In-memory read-only GitHub connector for tests. Records every call so a test
 * can assert read-only behaviour (no mutation surface exists) and which files
 * were read.
 */
export class FakeGitHubReadApi implements GitHubReadApi {
  readonly headCalls: Array<{ repo: RepoRef; ref: string | undefined }> = []
  readonly fileReads: Array<{ path: string; ref: string | undefined }> = []

  constructor(private readonly behavior: FakeGitHubBehavior) {}

  async getRemoteHead(repo: RepoRef, ref?: string): Promise<ConnectorRead<string>> {
    this.headCalls.push({ repo, ref })
    if (this.behavior.head === 'unavailable') {
      return { ok: false, reason: 'unavailable' }
    }
    return { ok: true, value: this.behavior.head }
  }

  async readFile(_repo: RepoRef, path: string, ref?: string): Promise<ConnectorRead<string>> {
    this.fileReads.push({ path, ref })
    const content = this.behavior.files?.[path]
    if (content === undefined) return { ok: false, reason: 'unavailable' }
    return { ok: true, value: content }
  }
}
