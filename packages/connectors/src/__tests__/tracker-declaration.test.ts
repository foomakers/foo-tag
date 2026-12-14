import { describe, it, expect, beforeEach } from 'vitest'
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { readDeclaredTracker } from '../tracker-declaration.js'

let root: string
const write = (text: string) => {
  mkdirSync(join(root, '.pair/adoption/tech'), { recursive: true })
  writeFileSync(join(root, '.pair/adoption/tech/way-of-working.md'), text)
}
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'decl-'))
})

describe('readDeclaredTracker', () => {
  it('declared github', () => {
    write(
      '# W\n\n## Project Management\n\n- GitHub Projects is adopted.\n\n## Quality\n- Linear mention\n',
    )
    expect(readDeclaredTracker(root)).toBe('github')
  })
  it('declared linear', () => {
    write('## Project Management\n\n- Linear is the tracker.\n')
    expect(readDeclaredTracker(root)).toBe('linear')
  })
  it('undeclared: missing file, missing section, no tool', () => {
    expect(readDeclaredTracker(root)).toBe('none')
    write('## Quality\n- x\n')
    expect(readDeclaredTracker(root)).toBe('none')
    write('## Project Management\n\n- Jira.\n')
    expect(readDeclaredTracker(root)).toBe('none')
  })
  it('ambiguous or unreadable → unreadable', () => {
    write('## Project Management\n\n- GitHub and Linear.\n')
    expect(readDeclaredTracker(root)).toBe('unreadable')
    const dir = mkdtempSync(join(tmpdir(), 'decl-dir-'))
    mkdirSync(join(dir, '.pair/adoption/tech/way-of-working.md'), { recursive: true })
    expect(readDeclaredTracker(dir)).toBe('unreadable')
  })
})
