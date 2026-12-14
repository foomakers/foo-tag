import { describe, expect, it } from 'vitest'
import { capture, limits, marker, operations } from './progress-capture.js'

const raw = '<@U123> & test\n\nRun interrupted.'
const encoded = '&lt;@U123&gt; &amp; test\n\nRun interrupted.'

describe.each(operations)('%s', operation => {
  it('E1 renders agent text literally in both fields', async () => {
    const input = '<!channel> &lt; "😀" ' + raw
    const literal = '&lt;!channel&gt; &amp;lt; "😀" ' + encoded
    expect(await capture(operation, input)).toEqual({ 3000: literal, 40000: literal })
  })

  describe.each(limits)('%i units', limit => {
    const capacity = limit - marker.length

    it.each([0, 1])('E2 counts escape expansion at limit + %i', async extra => {
      const prefix = 'x'.repeat(limit - encoded.length + extra)
      const fields = await capture(operation, prefix + raw)
      for (const bound of limits) {
        const expected =
          limit + extra <= bound
            ? prefix
            : marker + 'x'.repeat(bound - marker.length - encoded.length)
        expect.soft(fields[bound].endsWith(encoded), 'escaped suffix at ' + bound).toBe(true)
        expect.soft(fields[bound] === expected + encoded, 'exact text at ' + bound).toBe(true)
      }
    })

    describe.each([
      ['&', '&amp;'],
      ['<', '&lt;'],
      ['>', '&gt;'],
    ])('%s', (token, entity) => {
      it.each(Array.from({ length: entity.length - 1 }, (_, index) => index + 1))(
        'E3 avoids partial entities with %i units free',
        async room => {
          const tail = 'a'.repeat(capacity - room)
          const fields = await capture(operation, 'x'.repeat(35) + token + tail)
          expect(fields[limit].slice(marker.length, marker.length + 2)).toBe('aa')
          expect(fields[limit] === marker + tail).toBe(true)
        },
      )

      it('E4 retains an entity that just fits', async () => {
        const tail = 'a'.repeat(capacity - entity.length)
        const fields = await capture(operation, 'x'.repeat(35) + token + tail)
        expect(fields[limit].startsWith(marker + entity)).toBe(true)
        expect(fields[limit] === marker + entity + tail).toBe(true)
      })
    })

    it.each(['', '\n\nRun interrupted.'])(
      'U1 drops a split emoji and retains the tail %#',
      async notice => {
        const tail = 'a'.repeat(capacity - 1 - notice.length) + notice
        const fields = await capture(operation, 'x'.repeat(30) + '😀' + tail)
        expect(fields[limit] === marker + tail).toBe(true)
      },
    )

    it.each([0, 1, 2])('X1 leaves %i units for the emoji after escaping', async room => {
      const padding = 'a'.repeat(capacity - room - encoded.length)
      const prefix = 'x'.repeat(40) + '😀'
      const fields = await capture(operation, prefix + padding + raw)
      const retained = room === 2 ? '😀' : ''
      const tail = marker + retained + padding + encoded
      const section =
        limit === 3000 ? tail : marker + 'a'.repeat(3000 - marker.length - encoded.length) + encoded
      const fallback = limit === 40000 ? tail : prefix + padding + encoded
      expect.soft(fields[3000] === section, 'exact section').toBe(true)
      expect.soft(fields[40000] === fallback, 'exact fallback').toBe(true)
    })
  })
})
