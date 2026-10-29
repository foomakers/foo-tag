import { describe, it, expect } from 'vitest'
import { parseBacklogQuery } from '../backlog.js'

// r0-4: WRITE_INTENT over-matches ambiguous read verbs ('update', 'run'), so a
// plain read request is flagged write:true and gets the misleading decline note
// (AC-4 decline path triggered on a non-write request). Witnesses are RED at the
// unfixed base (those verbs still flag write:true); controls stay green.
describe('parseBacklogQuery write-intent narrowing (r0-4)', () => {
  it('r1-g1-w1: "update me on open issues" is a plain read (write:false)', () => {
    expect(parseBacklogQuery('update me on open issues').write).toBe(false)
  })

  it('r1-g1-w2: "run through the open P0 issues" is a plain read (write:false)', () => {
    expect(parseBacklogQuery('run through the open P0 issues').write).toBe(false)
  })

  it('r1-g1-c1: a genuine create is still write:true', () => {
    expect(parseBacklogQuery('create an issue for this').write).toBe(true)
  })

  it('r1-g1-c2: a genuine close is still write:true', () => {
    expect(parseBacklogQuery('close #12 for me').write).toBe(true)
  })

  it('r1-g1-c3: a plain read stays write:false', () => {
    expect(parseBacklogQuery('show open issues').write).toBe(false)
  })
})
