import { describe, it, expect } from 'vitest'
import { isDeterministicCommand } from '../triage/command-gate.js'

describe('isDeterministicCommand (AC-3)', () => {
  it('recognizes restore with exactly one patch name', () => {
    expect(isDeterministicCommand('  RESTORE  web-20261225-abcdef123456 ')).toBe(true)
    expect(isDeterministicCommand('restore the old login page')).toBe(false)
  })

  // Controls: the deterministic grammar the gate must keep bypassing.
  it('matches the `run <skill>: …` form (control r1-g1-c3)', () => {
    expect(isDeterministicCommand('run refine: story 13')).toBe(true)
    expect(isDeterministicCommand('  RUN  deploy :  now')).toBe(true)
  })

  it('matches the bare status and skills commands (controls r1-g1-c1/c2)', () => {
    expect(isDeterministicCommand('status')).toBe(true)
    expect(isDeterministicCommand('skills')).toBe(true)
  })

  // Witnesses (r0-1): a read-only question that merely begins with a command
  // word must fall through to triage, not be swallowed as a deterministic
  // command and silently dropped. RED against the unfixed `\b`-anchored grammar.
  it('does not match a free-text question beginning with `status` (witness r1-g1-w1)', () => {
    expect(isDeterministicCommand('status of the latest release?')).toBe(false)
  })

  it('does not match a trailing-text `status` phrase (witness r1-g1-w2)', () => {
    expect(isDeterministicCommand('status please')).toBe(false)
  })

  it('does not match a free-text question beginning with `skills` (witness r1-g1-w3)', () => {
    expect(isDeterministicCommand('skills for python experts?')).toBe(false)
  })

  // Control: unrelated free text was already routed to triage and must stay so.
  it('does not match unrelated free-text questions (control r1-g1-c4)', () => {
    expect(isDeterministicCommand('what runs in CI?')).toBe(false)
    expect(isDeterministicCommand('run the tests for me')).toBe(false)
    expect(isDeterministicCommand('how do I check status')).toBe(false)
  })
})

describe('isDeterministicCommand lifecycle commands', () => {
  it('matches redo:, close and reopen', () => {
    for (const t of ['redo: again', 'REDO:', 'close', 'Reopen']) {
      expect(isDeterministicCommand(t)).toBe(true)
    }
  })
  it('leaves free text to triage', () => {
    for (const t of ['close the issue please', 'redo this', 'reopen #5?'])
      expect(isDeterministicCommand(t)).toBe(false)
  })
})

describe('isDeterministicCommand settings commands', () => {
  it.each(['model', 'Effort', 'model gpt-b', ' EFFORT  high ', 'model default'])(
    'matches "%s"',
    text => {
      expect(isDeterministicCommand(text)).toBe(true)
    },
  )
  it.each(['model gpt-b please', 'models', 'which model do you use?', 'effort is high, why?'])(
    'leaves "%s" to triage',
    text => {
      expect(isDeterministicCommand(text)).toBe(false)
    },
  )
})
