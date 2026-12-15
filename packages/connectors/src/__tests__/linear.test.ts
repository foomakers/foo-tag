import { describe, expect, it } from 'vitest'
import {
  LINEAR_READ_OPERATIONS,
  assertLinearReadOperation,
  isLinearReadOperation,
} from '../linear.js'

describe('Linear read-operation allow-list', () => {
  it('allows only list and get reads', () => {
    expect([...LINEAR_READ_OPERATIONS]).toEqual(['listIssues', 'getIssue'])
    for (const op of LINEAR_READ_OPERATIONS) {
      expect(isLinearReadOperation(op)).toBe(true)
      expect(() => assertLinearReadOperation(op)).not.toThrow()
    }
  })

  it('rejects any other operation', () => {
    for (const op of ['issueCreate', 'issueUpdate', 'commentCreate', '']) {
      expect(isLinearReadOperation(op)).toBe(false)
      expect(() => assertLinearReadOperation(op)).toThrow(/not allowed \(read-only\)/)
    }
  })
})
