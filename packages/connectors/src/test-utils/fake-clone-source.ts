import type { ConnectorRead, RepoRef } from '../github.js'
import type { InstallationTokenProvider, RepositoryCloneSource } from '../github/clone-source.js'

/** In-memory installation-token provider: a fixed token, or `unavailable`. */
export class FakeInstallationTokenProvider implements InstallationTokenProvider {
  readonly calls: RepoRef[] = []
  constructor(private readonly value: string | 'unavailable') {}
  async token(repo: RepoRef): Promise<ConnectorRead<string>> {
    this.calls.push(repo)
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
