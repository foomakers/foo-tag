import { describe, it, expect } from 'vitest'
import {
  GITHUB_READ_OPERATIONS,
  assertReadOperation,
  isReadOperation,
} from '../github.js'

describe('github read-operation allow-list', () => {
  it('accepts every declared read operation (AC-5)', () => {
    for (const op of GITHUB_READ_OPERATIONS) {
      expect(isReadOperation(op)).toBe(true)
    }
  })

  it('rejects any operation outside the read-only list', () => {
    for (const op of ['createFile', 'deleteRepo', 'merge', 'push', 'write']) {
      expect(isReadOperation(op)).toBe(false)
      expect(() => assertReadOperation(op)).toThrow(/read-only/)
    }
  })
})
