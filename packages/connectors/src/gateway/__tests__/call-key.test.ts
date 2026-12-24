import { describe, expect, it } from 'vitest'
import { callKey } from '../call-key.js'

const call = { channelId: 'C1', threadTs: '1.0', connector: 'crm', tool: 'create' }
const key = (input: unknown, more = {}) => callKey({ ...call, ...more }, input)

describe('callKey', () => {
  it('ignores the order of object keys at any depth', () => {
    expect(key({ a: 1, b: { c: [{ d: 1, e: 2 }], f: null } })).toBe(
      key({ b: { f: null, c: [{ e: 2, d: 1 }] }, a: 1 }),
    )
  })

  it.each([
    ['a value', { a: 2 }],
    ['a type', { a: '1' }],
    ['an extra field', { a: 1, b: null }],
    ['nesting', { a: { a: 1 } }],
  ])('changes with %s', (_, input) => {
    expect(key(input)).not.toBe(key({ a: 1 }))
  })

  it('changes with the order of a list', () => {
    expect(key([1, 2])).not.toBe(key([2, 1]))
  })

  it.each(['channelId', 'threadTs', 'connector', 'tool'])('changes with %s', field => {
    expect(key({}, { [field]: 'x' })).not.toBe(key({}))
  })

  it('carries nothing of the input', () => {
    expect(key({ note: 'secret' })).toMatch(/^[0-9a-f]{64}$/)
  })
})
