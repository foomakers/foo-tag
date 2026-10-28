import { describe, it, expect } from 'vitest'
import { triage } from '../triage.js'

describe('triage', () => {
  it('answers directly for a non-backlog message', () => {
    expect(triage({ text: 'hey there' }).kind).toBe('answer')
  })

  it('routes a backlog question to the connector-grounded path (AC-1)', () => {
    const decision = triage({ text: 'what are the open P0 issues?' })
    expect(decision.kind).toBe('backlog')
    if (decision.kind === 'backlog') {
      expect(decision.query).toMatchObject({ state: 'open', labels: ['P0'], write: false })
    }
  })

  it('routes a write/sandbox request to backlog so the read part is still answered (AC-4)', () => {
    const decision = triage({ text: 'close issue 12 and show open issues' })
    expect(decision.kind).toBe('backlog')
    if (decision.kind === 'backlog') expect(decision.query.write).toBe(true)
  })
})
