import type { ConnectorRead, RepoRef } from '../github.js'
import type {
  InstallationTokenProvider,
  InstallationTokenResult,
  InstallationTokenUse,
  RepositoryCloneSource,
} from '../github/clone-source.js'

/** In-memory installation-token provider with a fixed result. */
export class FakeInstallationTokenProvider implements InstallationTokenProvider {
  readonly calls: RepoRef[] = []
  constructor(private readonly value: string | InstallationTokenResult) {}
  async token(repo: RepoRef, _use: InstallationTokenUse): Promise<InstallationTokenResult> {
    this.calls.push(repo)
    if (typeof this.value !== 'string') return this.value
    if (this.value === 'unavailable') return { ok: false, reason: 'unavailable' }
    return { ok: true, value: this.value }
  }
}

/** In-memory clone source returning a fixed URL, or `unavailable`. */
export class FakeCloneSource implements RepositoryCloneSource {
  readonly calls: RepoRef[] = []
  constructor(private readonly url: string | 'unavailable') {}
  async cloneUrl(repo: RepoRef): Promise<ConnectorRead<string>> {
    this.calls.push(repo)
    if (this.url === 'unavailable') return { ok: false, reason: 'unavailable' }
    return { ok: true, value: this.url }
  }
}
