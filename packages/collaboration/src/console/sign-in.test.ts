import { createHash } from 'node:crypto'
import { openSqliteStorage } from '@learnn/storage-sqlite'
import { describe, expect, it } from 'vitest'
import type { GooglePort } from './google.js'
import { resolveSession } from './session.js'
import { completeSignIn, startSignIn } from './sign-in.js'

const NOW = 1_800_000_000_000
const config = {
  googleClientId: 'client-1',
  companyDomain: 'example.com',
  url: 'https://console.example',
  sessionHours: 8,
}

/** Google's token endpoint: each code works once. */
function fixture(over: Record<string, unknown> = {}) {
  const { consoleIdentity: store, orgRoles } = openSqliteStorage().ports.collaboration
  const { attempt, url } = startSignIn(config)
  const exchanged: { code: string; verifier: string; redirectUri: string }[] = []
  const google: GooglePort = {
    exchangeCode: async request => {
      if (exchanged.some(e => e.code === request.code)) throw new Error('invalid_grant')
      exchanged.push(request)
      return {
        iss: 'https://accounts.google.com',
        aud: 'client-1',
        exp: NOW / 1000 + 60,
        nonce: attempt.nonce,
        sub: 'g-1',
        email: 'ada@example.com',
        email_verified: true,
        hd: 'example.com',
        name: 'Ada',
        ...over,
      }
    },
  }
  const recorded: string[] = []
  const sessions: string[] = []
  const spied = {
    ...store,
    recordUser: (u: Parameters<typeof store.recordUser>[0]) => {
      recorded.push(u.id)
      return store.recordUser(u)
    },
    createSession: (s: Parameters<typeof store.createSession>[0]) => {
      sessions.push(s.tokenHash)
      return store.createSession(s)
    },
    findSessionUser: store.findSessionUser.bind(store),
    deleteSession: store.deleteSession.bind(store),
  }
  const deps = { config, google, store: spied, orgRoles, now: NOW }
  return { deps, store, orgRoles, attempt, url: new URL(url), exchanged, recorded, sessions }
}
type Fixture = ReturnType<typeof fixture>
const callback = (f: Fixture) => ({ state: f.attempt.state, code: 'code-1' })
const nothingStored = (f: Fixture) => expect([f.recorded, f.sessions]).toEqual([[], []])

describe('startSignIn', () => {
  it('sends the user to Google with state, nonce, a PKCE challenge and the domain hint', () => {
    const { attempt, url } = fixture()
    expect(url.origin + url.pathname).toBe('https://accounts.google.com/o/oauth2/v2/auth')
    expect(Object.fromEntries(url.searchParams)).toEqual({
      response_type: 'code',
      client_id: 'client-1',
      redirect_uri: 'https://console.example/api/auth/callback',
      scope: 'openid email profile',
      state: attempt.state,
      nonce: attempt.nonce,
      code_challenge: createHash('sha256').update(attempt.verifier).digest('base64url'),
      code_challenge_method: 'S256',
      hd: 'example.com',
      prompt: 'select_account',
    })
    expect(url.href).not.toContain(attempt.verifier)
  })

  it('draws fresh 256-bit values for every attempt', () => {
    const [a, b] = [startSignIn(config).attempt, startSignIn(config).attempt]
    const values = [a.state, a.nonce, a.verifier, b.state, b.nonce, b.verifier]
    expect(new Set(values).size).toBe(6)
    for (const v of values) expect(Buffer.from(v, 'base64url')).toHaveLength(32)
  })
})

describe('completeSignIn', () => {
  it('signs in a company account: user recorded, session open for the configured hours', async () => {
    const f = fixture()
    const result = await completeSignIn(f.deps, f.attempt, callback(f))
    if (result.kind !== 'signed-in') throw new Error(result.kind)
    expect(result.expiresAt).toBe(NOW + 8 * 3_600_000)
    expect(await resolveSession(f.store, result.token, NOW)).toEqual({
      id: 'g-1',
      email: 'ada@example.com',
      name: 'Ada',
    })
    expect(f.exchanged).toEqual([
      {
        code: 'code-1',
        verifier: f.attempt.verifier,
        redirectUri: 'https://console.example/api/auth/callback',
      },
    ])
  })

  it('accepts the issuer without a scheme, which Google also documents', async () => {
    const f = fixture({ iss: 'accounts.google.com' })
    expect((await completeSignIn(f.deps, f.attempt, callback(f))).kind).toBe('signed-in')
  })

  it('shows the email of an account without a name', async () => {
    const f = fixture({ name: undefined })
    const result = await completeSignIn(f.deps, f.attempt, callback(f))
    if (result.kind !== 'signed-in') throw new Error(result.kind)
    expect((await resolveSession(f.store, result.token, NOW))?.name).toBe('ada@example.com')
  })

  it.each([
    ['another domain', { hd: 'other.com' }],
    ['no hd, even with a company address', { hd: undefined }],
    ['an unverified email', { email_verified: false }],
    ['email_verified that is not true', { email_verified: 'false' }],
  ])('refuses access to %s', async (_, claims) => {
    const f = fixture(claims)
    expect(await completeSignIn(f.deps, f.attempt, callback(f))).toEqual({
      kind: 'refused',
      reason: 'access-refused',
    })
    nothingStored(f)
  })

  it.each([
    ['a wrong nonce', { nonce: 'other' }],
    ['a missing nonce', { nonce: undefined }],
    ['an expired ID token', { exp: NOW / 1000 }],
    ['a missing expiry', { exp: undefined }],
    ['another issuer', { iss: 'https://evil.example' }],
    ['another audience', { aud: 'client-2' }],
    ['a missing subject', { sub: undefined }],
    ['a missing email', { email: undefined }],
  ])('asks to retry on %s', async (_, claims) => {
    const f = fixture(claims)
    expect(await completeSignIn(f.deps, f.attempt, callback(f))).toEqual({
      kind: 'refused',
      reason: 'retry',
    })
    nothingStored(f)
  })

  it('asks to retry without calling Google: state mismatch, no attempt, cancelled consent, no code', async () => {
    const f = fixture()
    const { state, code } = callback(f)
    for (const [attempt, answer] of [
      [f.attempt, { state: 'other', code }],
      [f.attempt, { code }],
      [undefined, { state, code }],
      [f.attempt, { state, error: 'access_denied' }],
      [f.attempt, { state, code, error: 'server_error' }],
      [f.attempt, { state }],
    ] as const)
      expect(await completeSignIn(f.deps, attempt, answer)).toEqual({
        kind: 'refused',
        reason: 'retry',
      })
    expect(f.exchanged).toEqual([])
    nothingStored(f)
  })

  it('opens no second session on a replayed callback', async () => {
    const f = fixture()
    await completeSignIn(f.deps, f.attempt, callback(f))
    await expect(completeSignIn(f.deps, f.attempt, callback(f))).rejects.toThrow()
    expect(f.sessions).toHaveLength(1)
  })

  it('opens no session when the store fails', async () => {
    const f = fixture()
    const store = { ...f.deps.store, recordUser: () => Promise.reject(new Error('down')) }
    await expect(completeSignIn({ ...f.deps, store }, f.attempt, callback(f))).rejects.toThrow(
      'down',
    )
    expect(f.sessions).toEqual([])
  })
})

describe('org admin seed (#156)', () => {
  it('makes a seeded email org admin at its first sign-in', async () => {
    const f = fixture({ email: 'Ada@example.com' })
    await f.orgRoles.seedOrgAdmins(['ada@example.com'])
    await completeSignIn(f.deps, f.attempt, callback(f))
    expect(await f.orgRoles.listOrgAdmins()).toEqual(['g-1'])
  })

  it.each([
    ['another domain', { hd: 'other.example' }],
    ['an unverified email', { email_verified: false }],
    ['another email', { email: 'eve@example.com' }],
  ])('grants nothing to %s', async (_, claims) => {
    const f = fixture(claims)
    await f.orgRoles.seedOrgAdmins(['ada@example.com'])
    await completeSignIn(f.deps, f.attempt, callback(f))
    expect(await f.orgRoles.listOrgAdmins()).toEqual([])
  })

  it('opens no session when the seed cannot be read', async () => {
    const f = fixture()
    const orgRoles = { claimSeed: () => Promise.reject(new Error('store down')) }
    await expect(completeSignIn({ ...f.deps, orgRoles }, f.attempt, callback(f))).rejects.toThrow(
      'store down',
    )
    expect(f.sessions).toEqual([])
  })
})
