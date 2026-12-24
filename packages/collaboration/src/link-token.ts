import { createHmac, timingSafeEqual } from 'node:crypto'

const PREFIX = 'ftl1'

export interface LinkClaims {
  tokenId: string
  teamId: string
  userId: string
  channelId: string
  threadTs: string
  generation: number
  expiresAt: number
  /** Absent for the account link: a token serves one page only. */
  purpose?: 'tune'
}

export type LinkVerdict =
  | { status: 'valid'; claims: LinkClaims }
  | { status: 'tampered' }
  | { status: 'expired' }

const sign = (key: string, payload: string): string =>
  createHmac('sha256', key).update(`${PREFIX}.${payload}`).digest('base64url')

/** `ftl1.<claims>.<HMAC-SHA256>`, URL-fragment safe. */
export function mintLinkToken(key: string, claims: LinkClaims): string {
  const payload = Buffer.from(JSON.stringify(claims)).toString('base64url')
  return `${PREFIX}.${payload}.${sign(key, payload)}`
}

export function verifyLinkToken(
  key: string,
  token: string,
  now: number,
  purpose?: LinkClaims['purpose'],
): LinkVerdict {
  const parts = token.split('.')
  const [prefix, payload, signature] = parts
  if (parts.length !== 3 || prefix !== PREFIX || !payload || !signature)
    return { status: 'tampered' }
  const expected = Buffer.from(sign(key, payload))
  const actual = Buffer.from(signature)
  if (expected.length !== actual.length || !timingSafeEqual(expected, actual)) {
    return { status: 'tampered' }
  }
  const claims = JSON.parse(Buffer.from(payload, 'base64url').toString()) as LinkClaims
  if (claims.purpose !== purpose) return { status: 'tampered' }
  return now >= claims.expiresAt ? { status: 'expired' } : { status: 'valid', claims }
}
