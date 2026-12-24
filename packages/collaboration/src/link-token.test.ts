import { describe, expect, it } from 'vitest'
import { mintLinkToken, verifyLinkToken, type LinkClaims } from './link-token.js'

const key = 'k'.repeat(32)
const claims: LinkClaims = {
  tokenId: 'nonce-1',
  teamId: 'T1',
  userId: 'U1',
  channelId: 'C1',
  threadTs: '1.0',
  generation: 2,
  expiresAt: 1_000,
}
const token = mintLinkToken(key, claims)

describe('link token (AC1, AC3)', () => {
  it('gives back its claims until it expires', () => {
    expect(verifyLinkToken(key, token, 999)).toEqual({ status: 'valid', claims })
    expect(verifyLinkToken(key, token, 1_000)).toEqual({ status: 'expired' })
  })

  it('is recognizable and safe in a URL fragment', () => {
    expect(token).toMatch(/^ftl1\.[\w-]+\.[\w-]+$/)
  })

  it('refuses a payload it did not sign', () => {
    const [prefix, , signature] = token.split('.')
    const [, other] = mintLinkToken(key, { ...claims, userId: 'U2' }).split('.')
    expect(verifyLinkToken(key, `${prefix}.${other}.${signature}`, 0)).toEqual({
      status: 'tampered',
    })
  })

  it('refuses another key, before looking at the expiry', () => {
    expect(verifyLinkToken('x'.repeat(32), token, 5_000)).toEqual({ status: 'tampered' })
  })

  it.each([
    '',
    'ftl1',
    'ftl1..',
    'a.b.c',
    `${token}x`,
    token.slice(0, -1),
    `${token}.x`,
    'ftl1.é.é',
  ])('refuses malformed input: %j', bad => {
    expect(verifyLinkToken(key, bad, 0)).toEqual({ status: 'tampered' })
  })
})
