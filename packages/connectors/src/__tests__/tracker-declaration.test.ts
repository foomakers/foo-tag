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
      '# W\n\n## Project Management\n\n- GitHub Projects is adopted for project management.\n\n## Quality\n- Linear mention\n',
    )
    expect(readDeclaredTracker(root)).toBe('github')
  })
  it('declared linear', () => {
    write('## Project Management\n\n- Linear is adopted for project management.\n')
    expect(readDeclaredTracker(root)).toBe('linear')
  })
  it('undeclared: missing file, missing section, no tool', () => {
    expect(readDeclaredTracker(root)).toBe('none')
    write('## Quality\n- x\n')
    expect(readDeclaredTracker(root)).toBe('none')
    write('## Project Management\n\n- Jira is adopted for project management.\n')
    expect(readDeclaredTracker(root)).toBe('none')
  })
  it('ambiguous or unreadable → unreadable', () => {
    write(
      '## Project Management\n\n- GitHub is adopted for project management.\n- Linear is adopted for project management.\n',
    )
    expect(readDeclaredTracker(root)).toBe('unreadable')
    const dir = mkdtempSync(join(tmpdir(), 'decl-dir-'))
    mkdirSync(join(dir, '.pair/adoption/tech/way-of-working.md'), { recursive: true })
    expect(readDeclaredTracker(dir)).toBe('unreadable')
  })
  it('Linear adopted with GitHub as code host → linear (F2)', () => {
    write(
      '## Project Management\n\n- Linear is adopted for project management.\n- Code host: PRs on GitHub.\n',
    )
    expect(readDeclaredTracker(root)).toBe('linear')
  })
  it('pm-tool line under a ### subheading → read (F2)', () => {
    write(
      '## Project Management\n\n### Declaration\n\n- `pm-tool`: `linear`\n\n## Git Workflow\n- `code-host`: `github`\n',
    )
    expect(readDeclaredTracker(root)).toBe('linear')
  })
  it('pm-tool of an unsupported tool → none (F2)', () => {
    write('## Project Management\n\n- `pm-tool`: `filesystem`\n')
    expect(readDeclaredTracker(root)).toBe('none')
  })
  it('KB alias github-projects → github (F6)', () => {
    write('## Project Management\n\n- `pm-tool`: `github-projects`\n')
    expect(readDeclaredTracker(root)).toBe('github')
  })
  it('fenced example in the section is never read (F6)', () => {
    write(
      '## Project Management\n\n- GitHub is adopted for project management.\n\n```md\n- Linear is adopted for project management.\n```\n',
    )
    expect(readDeclaredTracker(root)).toBe('github')
  })
})
