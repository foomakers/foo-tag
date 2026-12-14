import { expect, it } from 'vitest'
import { issueCapability } from './capability.js'

it('accepts only its opaque token, current binding, and unexpired generation', () => {
  const binding = { job: 'one', run: 'two', generation: 3 }
  const cap = issueCapability(binding, 100)
  expect(cap.validate(cap.token, binding, 99)).toBe(true)
  for (const other of [{ job: 'two' }, { run: 'one' }, { generation: 4 }]) {
    expect(cap.validate(cap.token, { ...binding, ...other }, 99)).toBe(false)
  }
  expect(cap.validate(issueCapability(binding, 100).token, binding, 99)).toBe(false)
  expect(cap.validate(undefined, binding, 99)).toBe(false)
  expect(cap.validate(cap.token, binding, 100)).toBe(false)
  cap.revoke()
  expect(cap.validate(cap.token, binding, 99)).toBe(false)
})
