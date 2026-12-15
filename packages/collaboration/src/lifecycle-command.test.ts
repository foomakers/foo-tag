import { describe, it, expect } from 'vitest'
import { parseLifecycleCommand } from './lifecycle-command.js'

describe('parseLifecycleCommand', () => {
  it('parses redo with text, keeping later colons', () => {
    expect(parseLifecycleCommand('redo: fix: the bug')).toEqual({
      kind: 'redo',
      input: 'fix: the bug',
    })
  })
  it('parses empty redo as empty input', () => {
    expect(parseLifecycleCommand('redo:')).toEqual({ kind: 'redo', input: '' })
    expect(parseLifecycleCommand('  REDO :  ')).toEqual({ kind: 'redo', input: '' })
  })
  it('parses bare close and reopen, case-insensitive', () => {
    expect(parseLifecycleCommand('close')).toEqual({ kind: 'close' })
    expect(parseLifecycleCommand(' Reopen ')).toEqual({ kind: 'reopen' })
  })
  it('returns null for malformed or other text', () => {
    for (const t of ['redo', 'redo this', 'close it', 'reopen please', 'closed', 'run x: y', ''])
      expect(parseLifecycleCommand(t)).toBeNull()
  })
})
