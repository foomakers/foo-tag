import { describe, expect, it } from 'vitest'
import { pad, unpad, P } from './keys.js'

describe('keys', () => {
  it('pads so lexical order is numeric order', () => {
    expect(pad(9) < pad(10)).toBe(true)
    expect(unpad(pad(42))).toBe(42)
  })
  it('audit partitions are per operation', () => {
    expect(P.audit(3)).not.toBe(P.audit(4))
  })
})
