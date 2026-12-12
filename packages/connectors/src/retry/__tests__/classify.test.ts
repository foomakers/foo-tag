import { describe, it, expect } from 'vitest'
import { classifyFailure } from '../classify.js'

describe('classifyFailure', () => {
  it.each([401, 403])('%i → revoked', status => expect(classifyFailure({ status })).toBe('revoked'))
  it.each([429, 503, 500, 502])('%i → transient', status =>
    expect(classifyFailure({ status })).toBe('transient'),
  )
  it('network error (no status) → transient', () =>
    expect(classifyFailure(new TypeError('fetch failed'))).toBe('transient'))
  it('non-object throw → transient', () => expect(classifyFailure('boom')).toBe('transient'))
  it('per-connector override wins', () => {
    expect(classifyFailure({ status: 401 }, { 401: 'transient' })).toBe('transient')
    expect(classifyFailure({ status: 404 }, { 404: 'revoked' })).toBe('revoked')
  })
})
