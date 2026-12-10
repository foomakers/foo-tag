import { describe, it, expect } from 'vitest'
import { parseSkillCommand, resolveRun } from '../skill-command.js'

describe('parseSkillCommand (AC-1: deterministic grammar)', () => {
  it('parses `run <skill>: <input>` into skill and input', () => {
    expect(parseSkillCommand('run refine: story 13')).toEqual({
      kind: 'run',
      skill: 'refine',
      input: 'story 13',
    })
  })

  it('tolerates spacing around the skill and colon', () => {
    expect(parseSkillCommand('  RUN  deploy :  now ')).toEqual({
      kind: 'run',
      skill: 'deploy',
      input: 'now',
    })
  })

  it('parses an empty input after the colon as a no-input run (empty-input edge)', () => {
    expect(parseSkillCommand('run refine:')).toEqual({ kind: 'run', skill: 'refine', input: '' })
    expect(parseSkillCommand('run refine:   ')).toEqual({ kind: 'run', skill: 'refine', input: '' })
  })

  it('keeps a multi-word / colon-bearing input intact', () => {
    expect(parseSkillCommand('run refine: fix bug: the parser')).toEqual({
      kind: 'run',
      skill: 'refine',
      input: 'fix bug: the parser',
    })
  })

  it('parses the bare `skills` listing command', () => {
    expect(parseSkillCommand('skills')).toEqual({ kind: 'list' })
    expect(parseSkillCommand('  SKILLS  ')).toEqual({ kind: 'list' })
  })

  it('returns null for non-commands and malformed run forms', () => {
    expect(parseSkillCommand('what skills are there?')).toBeNull()
    expect(parseSkillCommand('skills please')).toBeNull()
    expect(parseSkillCommand('run refine without a colon')).toBeNull()
    expect(parseSkillCommand('run : no skill')).toBeNull()
  })
})

describe('resolveRun (AC-3: unknown name → nothing runs)', () => {
  const runnable = [{ name: 'refine' }, { name: 'deploy' }]

  it('resolves an exact name against the validated set', () => {
    expect(resolveRun(runnable, 'refine')).toEqual({ name: 'refine' })
  })

  it('returns null for an unknown name', () => {
    expect(resolveRun(runnable, 'ghost')).toBeNull()
  })

  it('returns null against an empty set', () => {
    expect(resolveRun([], 'refine')).toBeNull()
  })
})

describe('parseSkillCommand status (AC-1, AC-4)', () => {
  it('parses a bare status, ignoring whitespace and case', () => {
    expect(parseSkillCommand('status')).toEqual({ kind: 'status' })
    expect(parseSkillCommand('  STATUS  ')).toEqual({ kind: 'status' })
  })

  it('does not treat free text starting with status/skills as a command', () => {
    expect(parseSkillCommand('status please')).toBeNull()
    expect(parseSkillCommand('what skills are there?')).toBeNull()
    expect(parseSkillCommand('skills please')).toBeNull()
  })
})
