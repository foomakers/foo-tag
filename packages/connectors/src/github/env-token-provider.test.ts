import { describe, expect, it } from 'vitest'

const repo = { owner: 'org', name: 'project' }

describe('EnvInstallationTokenProvider', () => {
  it.each([
    ['read', 'legacy-read'],
    ['mount', 'legacy-mount'],
    ['issue-write', 'legacy-issue-write'],
  ] as const)('supplies the legacy %s token', async (use, value) => {
    const { EnvInstallationTokenProvider } = await import('./env-token-provider.js')
    const provider = new EnvInstallationTokenProvider({
      read: 'legacy-read',
      mount: 'legacy-mount',
      issueWrite: 'legacy-issue-write',
    })

    expect(await provider.token(repo, use)).toEqual({ ok: true, value })
  })

  it('does not substitute a different grant when a legacy token is missing', async () => {
    const { EnvInstallationTokenProvider } = await import('./env-token-provider.js')
    const provider = new EnvInstallationTokenProvider({ read: 'legacy-read' })

    expect(await provider.token(repo, 'mount')).toMatchObject({ ok: false, reason: 'unavailable' })
    expect(await provider.token(repo, 'issue-write')).toMatchObject({
      ok: false,
      reason: 'unavailable',
    })
  })
})
