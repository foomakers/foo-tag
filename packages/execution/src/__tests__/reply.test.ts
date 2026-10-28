import { describe, it, expect } from 'vitest'
import { composeGroundedReply, CANNOT_GROUND } from '../coordinator/reply.js'
import type { GroundingResult } from '../repository-workspace/source-selection.js'

function grounding(
  partial: Partial<GroundingResult> & Pick<GroundingResult, 'source'>,
): GroundingResult {
  return { files: [{ path: 'src/a.ts', content: 'x' }], grounded: true, ...partial }
}

describe('composeGroundedReply (T-5)', () => {
  it('cites the files and states the local-current source (AC-1)', () => {
    const reply = composeGroundedReply('the answer', grounding({ source: 'local-current' }))
    expect(reply).toContain('the answer')
    expect(reply).toContain('up to date')
    expect(reply).toContain('Sources: src/a.ts')
  })

  it('states the source for a refreshed local copy (AC-2)', () => {
    const reply = composeGroundedReply('a', grounding({ source: 'refreshed' }))
    expect(reply).toContain('refreshed from the remote head')
  })

  it('states the GitHub API source (AC-2)', () => {
    const reply = composeGroundedReply('a', grounding({ source: 'github-api' }))
    expect(reply).toContain('via the GitHub API')
  })

  it('notes freshness could not be confirmed (AC-4)', () => {
    const reply = composeGroundedReply('a', grounding({ source: 'local-unconfirmed' }))
    expect(reply).toContain('could not confirm')
  })

  it('states inability to ground when no source was usable (AC-4)', () => {
    const reply = composeGroundedReply('a', { source: 'none', files: [], grounded: false })
    expect(reply).toBe(CANNOT_GROUND)
  })
})
