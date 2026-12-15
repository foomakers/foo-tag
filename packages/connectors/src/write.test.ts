import { describe, expect, it } from 'vitest'
import { assertWriteOperation, classifyWriteError } from './write.js'

describe('assertWriteOperation', () => {
  it('rejects an operation outside the allow-list', () => {
    expect(() => assertWriteOperation({ operations: ['issue.create'] }, 'issue.delete')).toThrow(
      /not allowed/,
    )
  })
  it('accepts a listed operation', () => {
    expect(() =>
      assertWriteOperation({ operations: ['issue.create'] }, 'issue.create'),
    ).not.toThrow()
  })
})

describe('classifyWriteError', () => {
  it.each([
    [undefined],
    [new Error('socket hang up')],
    [{ status: 500 }],
    [{ status: 408 }],
    [{ status: 429 }],
  ])('ambiguous %o → uncertain', e => expect(classifyWriteError(e)).toBe('uncertain'))
  it.each([[{ status: 400 }], [{ status: 404 }], [{ status: 422 }]])(
    'client rejection %o → failed',
    e => expect(classifyWriteError(e)).toBe('failed'),
  )
})
