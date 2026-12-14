import { describe, expect, it } from 'vitest'
import { capture, limits, marker, operations } from './progress-capture.js'

describe.each(operations)('%s', operation => {
  it('C1 keeps plain text on the original thread or anchor', async () => {
    const text = 'Caffè 😀\n\nRun stopped.'
    expect(await capture(operation, text)).toEqual({ 3000: text, 40000: text })
  })

  describe.each(limits)('%i units', limit => {
    it('C2 preserves an exact fit', async () => {
      const text = 'a'.repeat(limit - 2) + '😀'
      const fields = await capture(operation, text)
      expect(fields[limit] === text).toBe(true)
    })

    it.each(['before', 'after'])('C3 cuts %s a whole emoji at one over', async side => {
      const emoji = side === 'before' ? '😀' : ''
      const tail = emoji + 'a'.repeat(limit - marker.length - emoji.length)
      const prefix =
        side === 'before' ? 'x'.repeat(marker.length + 1) : 'x'.repeat(marker.length - 1) + '😀'
      const fields = await capture(operation, prefix + tail)
      expect(fields[limit] === marker + tail).toBe(true)
    })
  })
})
