import { describe, it, expect } from 'vitest'
import { buildFinalResult } from './result-builder.js'
import type { RunOutcome } from './result.types.js'

const fullOutcome: RunOutcome = {
  summary: 'Refined 2 issues and read the spec.',
  toolsRead: ['read-file', 'search'],
  writes: [
    { summary: 'Updated #29', issue: { title: 'Refine story', url: 'https://x/29' } },
    { summary: 'Created #41', issue: { title: 'New task', url: 'https://x/41' } },
  ],
}

describe('buildFinalResult', () => {
  it('lists tools read, writes made and flattened issue links (AC-1)', () => {
    const result = buildFinalResult(fullOutcome)
    expect(result.summary).toBe('Refined 2 issues and read the spec.')
    expect(result.toolsRead).toEqual(['read-file', 'search'])
    expect(result.writes).toHaveLength(2)
    expect(result.issueLinks).toEqual([
      { title: 'Refine story', url: 'https://x/29' },
      { title: 'New task', url: 'https://x/41' },
    ])
  })

  it('de-duplicates issue links by url', () => {
    const result = buildFinalResult({
      summary: 's',
      toolsRead: [],
      writes: [
        { summary: 'a', issue: { title: 'Issue', url: 'https://x/29' } },
        { summary: 'b', issue: { title: 'Issue again', url: 'https://x/29' } },
      ],
    })
    expect(result.issueLinks).toEqual([{ title: 'Issue', url: 'https://x/29' }])
  })

  it('still yields a valid model for an empty/no-output run (summary, no attachments)', () => {
    const result = buildFinalResult({ summary: '   ', toolsRead: [], writes: [] })
    expect(result.summary).toBe('The run finished with no structured output to report.')
    expect(result.toolsRead).toEqual([])
    expect(result.writes).toEqual([])
    expect(result.issueLinks).toEqual([])
  })
})
