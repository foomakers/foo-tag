import { describe, expect, it } from 'vitest'
import { computeNextTag, latestTag, parseTag, previousTag } from './version.js'

describe('version', () => {
  it('parses a vX.Y.Z tag and rejects malformed ones', () => {
    expect(parseTag('v1.2.3')).toEqual({ major: 1, minor: 2, patch: 3 })
    expect(parseTag('1.2.3')).toBeNull()
    expect(parseTag('v1.2')).toBeNull()
  })

  it('finds the latest tag by semver order, not string order', () => {
    expect(latestTag(['v0.9.0', 'v0.10.0', 'v0.2.0'])).toBe('v0.10.0')
    expect(latestTag(['not-a-tag'])).toBeNull()
  })

  it('computes the next tag from the latest existing tag', () => {
    expect(computeNextTag(['v0.1.0', 'v0.2.0'], 'patch', '0.0.0')).toBe('v0.2.1')
    expect(computeNextTag(['v0.2.0'], 'minor', '0.0.0')).toBe('v0.3.0')
    expect(computeNextTag(['v0.2.0'], 'major', '0.0.0')).toBe('v1.0.0')
  })

  it('seeds the first tag from the package version when no tag exists', () => {
    expect(computeNextTag([], 'patch', '0.1.0')).toBe('v0.1.1')
    expect(computeNextTag([], 'minor', '0.1.0')).toBe('v0.2.0')
  })

  it('resolves the previous tag before the current one', () => {
    expect(previousTag(['v0.1.0', 'v0.2.0', 'v0.3.0'], 'v0.3.0')).toBe('v0.2.0')
    expect(previousTag(['v0.1.0'], 'v0.1.0')).toBeNull()
    expect(previousTag([], 'v0.1.0')).toBeNull()
  })
})
