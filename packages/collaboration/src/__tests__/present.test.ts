import { describe, it, expect } from 'vitest'
import { presentAnswer, presentError } from '../present.js'

describe('presentation', () => {
  it('trims the generated answer', () => {
    expect(presentAnswer('  hello  ')).toBe('hello')
  })

  it('surfaces a config-named error without leaking internals', () => {
    const msg = presentError('learnn-tag')
    expect(msg).toContain('learnn-tag')
    expect(msg).not.toContain('Error')
  })
})
