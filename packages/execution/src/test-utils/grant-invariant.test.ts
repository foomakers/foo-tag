import { describe, it, expect } from 'vitest'
import { assertGrantsUnchanged, snapshotGrants } from './grant-invariant.js'

const grants = { connectors: ['linear', 'github'], levels: ['read'] }

describe('grant invariant helper', () => {
  it('identical grants pass, order-insensitive', () => {
    const before = snapshotGrants(grants)
    expect(() =>
      assertGrantsUnchanged(before, { connectors: ['github', 'linear'], levels: ['read'] }),
    ).not.toThrow()
  })

  it('widened connector or level fails', () => {
    const before = snapshotGrants(grants)
    expect(() =>
      assertGrantsUnchanged(before, { ...grants, connectors: [...grants.connectors, 'slack'] }),
    ).toThrow('grants changed')
    expect(() => assertGrantsUnchanged(before, { ...grants, levels: ['read', 'write'] })).toThrow(
      'grants changed',
    )
  })

  it('narrowed grants fail too (any change is a violation)', () => {
    expect(() =>
      assertGrantsUnchanged(snapshotGrants(grants), { connectors: ['linear'], levels: ['read'] }),
    ).toThrow('grants changed')
  })

  it('snapshot is frozen and detached from the source', () => {
    const src = { connectors: ['linear'], levels: ['read'] }
    const snap = snapshotGrants(src)
    src.connectors.push('slack')
    expect(snap.connectors).toEqual(['linear'])
    expect(Object.isFrozen(snap)).toBe(true)
  })
})
