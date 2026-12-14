import { describe, it, expect } from 'vitest'
import { presentRecoveryBlocks } from '../present.js'

describe('presentRecoveryBlocks', () => {
  it('is empty-safe', () => {
    expect(presentRecoveryBlocks([])).toBe('')
  })

  it('lists every write per blocked run', () => {
    const text = presentRecoveryBlocks([
      { runId: 'r1', writes: [{ type: 'save', status: 'verified' }] },
      { runId: 'r2', writes: [{ type: 'publish', status: 'uncertain', detail: 'k9' }] },
    ])
    expect(text).toContain('Run r1')
    expect(text).toContain('save (verified)')
    expect(text).toContain('Run r2')
    expect(text).toContain('publish (uncertain): k9')
  })

  it('states when a run has no write details', () => {
    expect(presentRecoveryBlocks([{ runId: 'r3', writes: [] }])).toContain('no write details')
  })
})
