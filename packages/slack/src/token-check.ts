import { slackAuthTest } from '@learnn/shared'
import { BOT_SCOPES } from './manifest.js'

export type SlackTokenVerdict =
  | { status: 'accepted'; botUserId: string; botName: string; scopesVerified: boolean }
  | { status: 'missing-scope'; scopes: string[] }
  | { status: 'refused' }
  | { status: 'unreachable' }

const TIMEOUT_MS = 10_000

const REFUSALS = new Set([
  'invalid_auth',
  'not_authed',
  'account_inactive',
  'token_revoked',
  'token_expired',
])

interface AuthTestBody {
  ok?: boolean
  error?: string
  bot_id?: string
  user_id: string
  user: string
}

/** Calls `auth.test` with the token; never throws, so no error can quote the token. */
export async function checkSlackToken(
  token: string,
  fetcher: typeof fetch = fetch,
): Promise<SlackTokenVerdict> {
  try {
    const res = await slackAuthTest(token, (url, init) =>
      fetcher(url, { ...init, redirect: 'error', signal: AbortSignal.timeout(TIMEOUT_MS) }),
    )
    const body = (await res.json()) as AuthTestBody
    if (!body.ok) return { status: REFUSALS.has(body.error ?? '') ? 'refused' : 'unreachable' }
    if (!body.bot_id) return { status: 'refused' }
    const header = res.headers.get('x-oauth-scopes')
    if (header !== null) {
      const granted = new Set(header.split(',').map(scope => scope.trim()))
      const missing = BOT_SCOPES.filter(scope => !granted.has(scope))
      if (missing.length) return { status: 'missing-scope', scopes: missing }
    }
    return {
      status: 'accepted',
      botUserId: body.user_id,
      botName: body.user,
      scopesVerified: header !== null,
    }
  } catch {
    return { status: 'unreachable' }
  }
}

export function isSigningSecret(value: string): boolean {
  return /^[0-9a-f]{32}$/.test(value)
}
