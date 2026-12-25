import type { RepoRef } from '../github.js'
import type {
  GitHubAppMissingCause,
  InstallationTokenProvider,
  InstallationTokenUse,
} from './clone-source.js'

export type RepositoryAccessResult =
  | { status: 'accessible' }
  | { status: 'app-missing'; cause: GitHubAppMissingCause; installUrl: string }
  /** The check itself failed: nothing is known about the repository. */
  | { status: 'unavailable' }

/** Whether the service can reach a repository now. An answer never carries a token or a clone URL. */
export interface RepositoryAccess {
  check(repo: RepoRef, use?: InstallationTokenUse): Promise<RepositoryAccessResult>
}

const INSTALL_URL = /^https:\/\/github\.com\/apps\/[a-z0-9-]+\/installations\/new$/

export class GitHubAppRepositoryAccess implements RepositoryAccess {
  readonly #tokens: InstallationTokenProvider

  constructor(tokens: InstallationTokenProvider) {
    this.#tokens = tokens
  }

  async check(repo: RepoRef, use: InstallationTokenUse = 'read'): Promise<RepositoryAccessResult> {
    const grant = await this.#tokens
      .token(repo, use, { recheckInstallation: true })
      .catch(() => undefined)
    if (grant?.ok && grant.value) return { status: 'accessible' }
    if (grant?.ok === false && grant.reason === 'app-missing' && INSTALL_URL.test(grant.installUrl))
      return { status: 'app-missing', cause: grant.cause, installUrl: grant.installUrl }
    return { status: 'unavailable' }
  }
}
