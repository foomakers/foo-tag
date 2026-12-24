import { createHash, randomBytes } from 'node:crypto'
import type { ConsoleIdentityStore, ConsoleUser, OrgRoleStore } from '@learnn/shared'
import type { GooglePort } from './google.js'
import { openSession, type OpenedSession } from './session.js'

export interface SignInConfig {
  googleClientId: string
  companyDomain: string
  /** Console origin. */
  url: string
  sessionHours: number
}

/** What the browser keeps between the redirect to Google and the callback. */
export interface SignInAttempt {
  state: string
  nonce: string
  verifier: string
}

/** Query parameters of Google's redirect back. */
export interface SignInCallback {
  state?: string | undefined
  code?: string | undefined
  error?: string | undefined
}

export interface SignInDeps {
  config: SignInConfig
  google: GooglePort
  store: ConsoleIdentityStore
  orgRoles: Pick<OrgRoleStore, 'claimSeed'>
  now: number
}

export type SignInResult =
  | ({ kind: 'signed-in' } & OpenedSession)
  | { kind: 'refused'; reason: 'retry' | 'access-refused' }

const random = (): string => randomBytes(32).toString('base64url')
const redirectUri = (config: SignInConfig): string => new URL('/api/auth/callback', config.url).href

export function startSignIn(config: SignInConfig): { attempt: SignInAttempt; url: string } {
  const attempt = { state: random(), nonce: random(), verifier: random() }
  const query = new URLSearchParams({
    response_type: 'code',
    client_id: config.googleClientId,
    redirect_uri: redirectUri(config),
    scope: 'openid email profile',
    state: attempt.state,
    nonce: attempt.nonce,
    code_challenge: createHash('sha256').update(attempt.verifier).digest('base64url'),
    code_challenge_method: 'S256',
    hd: config.companyDomain,
    prompt: 'select_account',
  })
  return { attempt, url: `https://accounts.google.com/o/oauth2/v2/auth?${query}` }
}

/** Google and store failures throw; no session is open then. */
export async function completeSignIn(
  { config, google, store, orgRoles, now }: SignInDeps,
  attempt: SignInAttempt | undefined,
  { state, code, error }: SignInCallback,
): Promise<SignInResult> {
  if (!attempt || state !== attempt.state || error || !code)
    return { kind: 'refused', reason: 'retry' }
  const claims = await google.exchangeCode({
    code,
    verifier: attempt.verifier,
    redirectUri: redirectUri(config),
  })
  const user = isForAttempt(claims, config, attempt, now) ? userOf(claims) : undefined
  if (!user) return { kind: 'refused', reason: 'retry' }
  // `hd` is Google's word on the account's organization; an email suffix proves nothing.
  const { hd, email_verified: emailVerified } = claims
  if (hd !== config.companyDomain || emailVerified !== true)
    return { kind: 'refused', reason: 'access-refused' }
  await store.recordUser(user)
  await orgRoles.claimSeed(user)
  return { kind: 'signed-in', ...(await openSession(store, user.id, { now, ...config })) }
}

function isForAttempt(
  { iss, aud, exp, nonce }: Record<string, unknown>,
  config: SignInConfig,
  attempt: SignInAttempt,
  now: number,
): boolean {
  return (
    (iss === 'https://accounts.google.com' || iss === 'accounts.google.com') &&
    aud === config.googleClientId &&
    typeof exp === 'number' &&
    exp * 1000 > now &&
    nonce === attempt.nonce
  )
}

function userOf({ sub, email, name }: Record<string, unknown>): ConsoleUser | undefined {
  if (typeof sub !== 'string' || !sub || typeof email !== 'string' || !email) return undefined
  return { id: sub, email, name: typeof name === 'string' && name ? name : email }
}
