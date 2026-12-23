import type { ConnectorRead, RepoRef } from '../github.js'

/**
 * A read-only clone source for a bound repository: it yields an authenticated
 * clone URL only — the actual `git clone`/`fetch` is performed by Execution's
 * Repository Workspace (#10). No push/write surface exists on this seam (AC-5
 * read-only; business rule: the local copy is a read source only).
 */
export interface RepositoryCloneSource {
  /** An authenticated, read-only clone URL for the repo at its default host. */
  cloneUrl(repo: RepoRef): Promise<ConnectorRead<string>>
}

export type InstallationTokenUse = 'read' | 'mount' | 'issue-write'

export type GitHubAppMissingCause = 'not-installed' | 'suspended' | 'permission-not-granted'

export type InstallationTokenResult =
  | ConnectorRead<string>
  | { ok: false; reason: 'app-missing'; cause: GitHubAppMissingCause; installUrl: string }

/**
 * Supplies the token for a repository and its intended use. The provider owns
 * credential handling independently of repository content.
 */
export interface InstallationTokenProvider {
  token(repo: RepoRef, use: InstallationTokenUse): Promise<InstallationTokenResult>
}

export interface GitHubAppCloneSourceOptions {
  token: InstallationTokenProvider
  /** Git host; defaults to public GitHub. */
  host?: string
}

/**
 * A clone source backed by a GitHub App installation token. The token is
 * embedded as the `x-access-token` basic-auth user in an HTTPS clone URL — the
 * read path a `git clone` consumes — and never appears in any answer or log.
 * A token the provider cannot mint surfaces as a typed `unavailable` so the
 * caller takes the refresh-failure path (#10 AC-4) instead of seeing a throw.
 */
export class GitHubAppCloneSource implements RepositoryCloneSource {
  private readonly token: InstallationTokenProvider
  private readonly host: string

  constructor(opts: GitHubAppCloneSourceOptions) {
    this.token = opts.token
    this.host = (opts.host ?? 'github.com').replace(/^https?:\/\//, '').replace(/\/+$/, '')
  }

  async cloneUrl(repo: RepoRef): Promise<ConnectorRead<string>> {
    const minted = await this.token.token(repo, 'read')
    if (!minted.ok) {
      return minted.reason === 'app-missing' ? { ok: false, reason: 'unavailable' } : minted
    }
    const owner = encodeURIComponent(repo.owner)
    const name = encodeURIComponent(repo.name)
    return {
      ok: true,
      value: `https://x-access-token:${minted.value}@${this.host}/${owner}/${name}.git`,
    }
  }
}
