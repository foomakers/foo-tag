import { describe, expect, it } from 'vitest'
import { generateNotes } from './notes.js'

describe('generateNotes', () => {
  it('lists commit subjects since the previous tag', () => {
    const notes = generateNotes({
      tag: 'v0.2.0',
      previousTag: 'v0.1.0',
      commitSubjects: ['feat: add release script', 'fix: guard dirty tree'],
    })
    expect(notes).toContain('# v0.2.0')
    expect(notes).toContain('Changes since v0.1.0..v0.2.0')
    expect(notes).toContain('- feat: add release script')
    expect(notes).toContain('- fix: guard dirty tree')
  })

  it('marks the initial release when there is no previous tag', () => {
    const notes = generateNotes({ tag: 'v0.1.0', previousTag: null, commitSubjects: ['init'] })
    expect(notes).toContain('(initial release) → v0.1.0')
  })

  it('states when there are no changes', () => {
    const notes = generateNotes({ tag: 'v0.1.1', previousTag: 'v0.1.0', commitSubjects: [] })
    expect(notes).toContain('No changes recorded')
  })
})
