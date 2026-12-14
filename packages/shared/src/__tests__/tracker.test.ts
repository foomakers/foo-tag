import { describe, it, expect } from 'vitest'
import { parseTrackerId, isTrackerId } from '../tracker.js'

describe('parseTrackerId', () => {
  it('accepts supported ids, case-insensitive', () => {
    expect(parseTrackerId('github')).toBe('github')
    expect(parseTrackerId(' Linear ')).toBe('linear')
  })
  it('rejects unknown values with a typed result', () => {
    const r = parseTrackerId('jira')
    expect(isTrackerId(r)).toBe(false)
    expect(r).toEqual({ unsupported: 'jira' })
  })
})
