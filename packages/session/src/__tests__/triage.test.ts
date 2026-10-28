import { describe, it, expect } from 'vitest'
import { triage } from '../triage.js'

describe('triage', () => {
  it('answers directly for this story (AC-4)', () => {
    expect(triage({ text: 'hey <@U_BOT>' }).kind).toBe('answer')
  })
})
