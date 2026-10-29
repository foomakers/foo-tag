import { describe, it, expect } from 'vitest'
import { isDeterministicCommand } from '../triage/command-gate.js'

describe('isDeterministicCommand (AC-3)', () => {
  it('matches the `run <skill>: …` form', () => {
    expect(isDeterministicCommand('run refine: story 13')).toBe(true)
    expect(isDeterministicCommand('  RUN  deploy :  now')).toBe(true)
  })

  it('matches the status and skills commands', () => {
    expect(isDeterministicCommand('status')).toBe(true)
    expect(isDeterministicCommand('skills')).toBe(true)
    expect(isDeterministicCommand('status please')).toBe(true)
  })

  it('does not match free-text questions', () => {
    expect(isDeterministicCommand('what runs in CI?')).toBe(false)
    expect(isDeterministicCommand('run the tests for me')).toBe(false)
    expect(isDeterministicCommand('how do I check status')).toBe(false)
  })
})
