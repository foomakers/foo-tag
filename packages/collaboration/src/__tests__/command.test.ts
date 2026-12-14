import { describe, it, expect } from 'vitest'
import { parseThreadCommand, isCommandAuthorized } from '../command.js'

describe('parseThreadCommand (collaboration, T-3)', () => {
  it('parses stop and resume case-insensitively, trimming whitespace', () => {
    expect(parseThreadCommand('stop')).toBe('stop')
    expect(parseThreadCommand('  STOP ')).toBe('stop')
    expect(parseThreadCommand('Resume')).toBe('resume')
  })

  it('returns null for anything that is not a stop/resume command', () => {
    expect(parseThreadCommand('stop the job please')).toBeNull()
    expect(parseThreadCommand('status')).toBeNull()
    expect(parseThreadCommand('')).toBeNull()
  })
})

describe('isCommandAuthorized (collaboration, T-3)', () => {
  const allowlist = ['U_ALICE', 'U_BOB']

  it('authorizes a user on the allowlist by user ID', () => {
    expect(isCommandAuthorized('U_ALICE', allowlist)).toBe(true)
  })

  it('AC6: refuses a user absent from the allowlist (never by name/text)', () => {
    expect(isCommandAuthorized('U_MALLORY', allowlist)).toBe(false)
    expect(isCommandAuthorized('alice', allowlist)).toBe(false)
  })
})
