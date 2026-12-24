import type { RepoRef } from '../github.js'
import type {
  InstallationTokenProvider,
  InstallationTokenResult,
  InstallationTokenUse,
} from './clone-source.js'

export interface EnvInstallationTokenProviderOptions {
  read?: string
  mount?: string
  issueWrite?: string
}

export class EnvInstallationTokenProvider implements InstallationTokenProvider {
  readonly #tokens: EnvInstallationTokenProviderOptions

  constructor(tokens: EnvInstallationTokenProviderOptions) {
    this.#tokens = tokens
  }

  async token(_repo: RepoRef, use: InstallationTokenUse): Promise<InstallationTokenResult> {
    const value = this.#tokens[use === 'issue-write' ? 'issueWrite' : use]
    return value ? { ok: true, value } : { ok: false, reason: 'unavailable' }
  }
}
