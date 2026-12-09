import { describe, it, expect } from 'vitest'
import { CapabilityAuthority } from './capability.js'

const SECRET = 'test-secret-0123456789'
const bound = { jobId: 'j1', runId: 'r1', generation: 1 }

describe('CapabilityAuthority', () => {
  it('verifies a valid token and returns its binding', () => {
    const a = new CapabilityAuthority(SECRET, () => 1000)
    const v = a.verify(a.issue({ ...bound, ttlMs: 500 }))
    expect(v).toEqual({ ok: true, capability: { ...bound, expiresAt: 1500 } })
  })
  it('rejects expired', () => {
    let t = 1000
    const a = new CapabilityAuthority(SECRET, () => t)
    const token = a.issue({ ...bound, ttlMs: 500 })
    t = 1500
    expect(a.verify(token)).toEqual({ ok: false, reason: 'expired' })
  })
  it('rejects forged (tampered payload and foreign secret)', () => {
    const a = new CapabilityAuthority(SECRET)
    const token = a.issue({ ...bound, ttlMs: 5000 })
    const [, sig] = token.split('.')
    const other = Buffer.from(JSON.stringify({ ...bound, jobId: 'j2', expiresAt: 9e15 })).toString(
      'base64url',
    )
    expect(a.verify(`${other}.${sig}`)).toEqual({ ok: false, reason: 'forged' })
    const foreign = new CapabilityAuthority('another-secret-0123456').issue({
      ...bound,
      ttlMs: 5000,
    })
    expect(a.verify(foreign)).toEqual({ ok: false, reason: 'forged' })
  })
  it('rejects missing / malformed', () => {
    const a = new CapabilityAuthority(SECRET)
    expect(a.verify(undefined)).toEqual({ ok: false, reason: 'malformed' })
    expect(a.verify('abc')).toEqual({ ok: false, reason: 'malformed' })
  })
  it('rejects a revoked capability, other runs stay valid', () => {
    const a = new CapabilityAuthority(SECRET)
    const t1 = a.issue({ ...bound, ttlMs: 5000 })
    const t2 = a.issue({ ...bound, runId: 'r2', ttlMs: 5000 })
    a.revoke(bound)
    expect(a.verify(t1)).toEqual({ ok: false, reason: 'revoked' })
    expect(a.verify(t2).ok).toBe(true)
  })
  it('refuses a short secret', () => {
    expect(() => new CapabilityAuthority('x')).toThrow()
  })
})
