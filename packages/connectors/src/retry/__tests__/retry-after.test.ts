import { describe, it, expect } from 'vitest'
import { parseRetryAfter } from '../retry-after.js'

const now = Date.parse('Wed, 21 Oct 2026 07:28:00 GMT')

describe('parseRetryAfter', () => {
  it('parses delta-seconds', () => expect(parseRetryAfter('120', now)).toBe(120_000))
  it('parses an HTTP-date relative to now', () =>
    expect(parseRetryAfter('Wed, 21 Oct 2026 07:28:30 GMT', now)).toBe(30_000))
  it('a past HTTP-date is 0', () =>
    expect(parseRetryAfter('Wed, 21 Oct 2026 07:20:00 GMT', now)).toBe(0))
  it.each([undefined, null, '', 'soon', '-5', '1.5', 'garbage, date'])(
    'malformed/absent %s → undefined',
    v => expect(parseRetryAfter(v, now)).toBeUndefined(),
  )
})
