import { describe, it, expect } from 'vitest'
import type { RepoRef } from '../github.js'
import { GitHubAppCloneSource, type RepositoryCloneSource } from './clone-source.js'
import { FakeInstallationTokenProvider } from '../test-utils/index.js'

/**
 * Contract of the GitHub App clone source: it mints an authenticated, read-only
 * HTTPS clone URL and surfaces an unavailable token as a typed result — never a
 * throw, never a write/push surface. Reruns on connector-rule / provider changes
 * (testing strategy: contract test outside the fast gate).
 */
const repo: RepoRef = { owner: 'learnn-com', name: 'learnn-tag', branch: 'main' }

describe('GitHubAppCloneSource contract', () => {
  it('embeds the installation token as x-access-token in an HTTPS clone URL', async () => {
    const source = new GitHubAppCloneSource({
      token: new FakeInstallationTokenProvider('ghs_test_token'),
    })
    const url = await source.cloneUrl(repo)
    expect(url.ok).toBe(true)
    if (url.ok) {
      expect(url.value).toBe(
        'https://x-access-token:ghs_test_token@github.com/learnn-com/learnn-tag.git',
      )
    }
  })

  it('honours a custom host and strips any scheme/trailing slash', async () => {
    const source = new GitHubAppCloneSource({
      token: new FakeInstallationTokenProvider('ghs_test_token'),
      host: 'https://ghe.internal/',
    })
    const url = await source.cloneUrl(repo)
    expect(url.ok && url.value).toBe(
      'https://x-access-token:ghs_test_token@ghe.internal/learnn-com/learnn-tag.git',
    )
  })

  it('url-encodes owner and name so a crafted repo ref cannot alter the URL', async () => {
    const source = new GitHubAppCloneSource({
      token: new FakeInstallationTokenProvider('t'),
    })
    const url = await source.cloneUrl({ owner: 'a/b', name: 'c?d' })
    expect(url.ok && url.value).toBe('https://x-access-token:t@github.com/a%2Fb/c%3Fd.git')
  })

  it('propagates an unavailable token as a typed result — no throw (AC-4 input)', async () => {
    const source = new GitHubAppCloneSource({
      token: new FakeInstallationTokenProvider('unavailable'),
    })
    const url = await source.cloneUrl(repo)
    expect(url).toEqual({ ok: false, reason: 'unavailable' })
  })

  it('exposes only a read-only clone-URL surface — no push/write method', () => {
    const source: RepositoryCloneSource = new GitHubAppCloneSource({
      token: new FakeInstallationTokenProvider('t'),
    })
    const surface = source as unknown as Record<string, unknown>
    expect(typeof surface.cloneUrl).toBe('function')
    for (const forbidden of ['push', 'write', 'pushUrl', 'commit']) {
      expect(surface[forbidden]).toBeUndefined()
    }
  })
})
