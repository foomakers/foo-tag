import { describe, expect, it } from 'vitest'
import { FakeInstallationTokenProvider } from '../test-utils/index.js'
import type { InstallationTokenProvider, InstallationTokenResult } from './clone-source.js'
import { GitHubAppRepositoryAccess } from './repository-access.js'

const repo = { owner: 'org', name: 'web' }
const installUrl = 'https://github.com/apps/foo-tag/installations/new'
const unavailable = { status: 'unavailable' }

const check = (result: string | InstallationTokenResult) =>
  new GitHubAppRepositoryAccess(new FakeInstallationTokenProvider(result)).check(repo)

describe('GitHubAppRepositoryAccess', () => {
  it('a grant means accessible, and the token is not in the answer', async () => {
    expect(await check('ghs_secret')).toStrictEqual({ status: 'accessible' })
  })

  it.each(['not-installed', 'suspended', 'permission-not-granted'] as const)(
    'a missing App (%s) comes with its cause and install link',
    async cause => {
      const missing = { ok: false, reason: 'app-missing', cause, installUrl } as const
      expect(await check(missing)).toStrictEqual({ status: 'app-missing', cause, installUrl })
    },
  )

  it.each([
    'http://github.com/apps/x/installations/new',
    'https://evil.example/apps/x/installations/new',
    'https://x-access-token:ghs_secret@github.com/org/web.git',
  ])('never hands out another address: %s', async url => {
    const cause = 'not-installed' as const
    const missing = { ok: false, reason: 'app-missing', cause, installUrl: url } as const
    expect(await check(missing)).toStrictEqual(unavailable)
  })

  it('an unavailable check or an empty grant is unavailable', async () => {
    expect(await check('unavailable')).toStrictEqual(unavailable)
    expect(await check({ ok: true, value: '' })).toStrictEqual(unavailable)
  })

  it('a failing provider is unavailable, without its message', async () => {
    const tokens: InstallationTokenProvider = {
      token: async () => {
        throw new Error('ghs_secret')
      },
    }
    expect(await new GitHubAppRepositoryAccess(tokens).check(repo)).toStrictEqual(unavailable)
  })

  it('asks for the installation again, for the given use', async () => {
    const asked: unknown[] = []
    const tokens: InstallationTokenProvider = {
      token: async (...args) => {
        asked.push(args)
        return { ok: true, value: 't' }
      },
    }
    await new GitHubAppRepositoryAccess(tokens).check(repo, 'issue-write')
    expect(asked).toEqual([[repo, 'issue-write', { recheckInstallation: true }]])
  })
})
