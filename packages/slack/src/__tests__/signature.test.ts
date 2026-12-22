import { createHmac } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { verifySlackRequest } from '../signature.js'

const secret = 'shh'
const now = 1_700_000_000
const body = 'token=x&text=hi'
const sign = (ts: number, b = body) =>
  `v0=${createHmac('sha256', secret).update(`v0:${ts}:${b}`).digest('hex')}`
const check = (headers: Record<string, string | undefined>, b = body) =>
  verifySlackRequest({ body: b, headers, signingSecret: secret, nowSeconds: now })

describe('verifySlackRequest', () => {
  it('accepts a valid signature, case-insensitive header names', () => {
    expect(
      check({ 'X-Slack-Request-Timestamp': `${now}`, 'X-Slack-Signature': sign(now) }),
    ).toEqual({ ok: true })
  })

  it('rejects missing headers', () => {
    expect(check({})).toEqual({ ok: false, reason: 'missing-header' })
    expect(check({ 'x-slack-request-timestamp': `${now}` })).toEqual({
      ok: false,
      reason: 'missing-header',
    })
  })

  it('rejects a bad signature, even of the same length', () => {
    const bad = sign(now).replace(/.$/, c => (c === '0' ? '1' : '0'))
    const h = { 'x-slack-request-timestamp': `${now}`, 'x-slack-signature': bad }
    expect(check(h)).toEqual({ ok: false, reason: 'bad-signature' })
    expect(check({ ...h, 'x-slack-signature': 'v0=ab' })).toEqual({
      ok: false,
      reason: 'bad-signature',
    })
  })

  it('rejects a tampered body', () => {
    const h = { 'x-slack-request-timestamp': `${now}`, 'x-slack-signature': sign(now) }
    expect(check(h, 'other')).toEqual({ ok: false, reason: 'bad-signature' })
  })

  it('rejects timestamps older than 5 minutes and in the future', () => {
    for (const ts of [now - 301, now + 301]) {
      const h = { 'x-slack-request-timestamp': `${ts}`, 'x-slack-signature': sign(ts) }
      expect(check(h)).toEqual({ ok: false, reason: 'stale-timestamp' })
    }
    const edge = {
      'x-slack-request-timestamp': `${now - 300}`,
      'x-slack-signature': sign(now - 300),
    }
    expect(check(edge)).toEqual({ ok: true })
  })

  it('rejects a non-numeric timestamp', () => {
    const h = { 'x-slack-request-timestamp': 'abc', 'x-slack-signature': sign(now) }
    expect(check(h)).toEqual({ ok: false, reason: 'stale-timestamp' })
  })
})
