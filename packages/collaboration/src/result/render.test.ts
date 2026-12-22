import { describe, it, expect } from 'vitest'
import { link } from '@learnn/shared'
import { buildFinalResult } from './result-builder.js'
import { renderFinalResult, renderPublishFailure, renderSaveFailure } from './render.js'

describe('renderFinalResult', () => {
  it('renders summary, tools read, writes and issue links', () => {
    const text = renderFinalResult(
      buildFinalResult({
        summary: 'Refined #29',
        toolsRead: ['read-file', 'search'],
        writes: [{ summary: 'Updated #29', issue: { title: 'Story', url: 'https://x/29' } }],
      }),
    )
    expect(text).toContain('Refined #29')
    expect(text).toContain('Tools read:* read-file, search')
    expect(text).toContain(`Updated #29 — ${link('Story', 'https://x/29')}`)
    expect(text).toContain(link('Story', 'https://x/29'))
  })

  it('surfaces withheld files with their reason, never the content (AC-2)', () => {
    const text = renderFinalResult(buildFinalResult({ summary: 's', toolsRead: [], writes: [] }), [
      { name: 'leak.txt', reason: 'secret-detected' },
    ])
    expect(text).toContain('Withheld (not attached):')
    expect(text).toContain('leak.txt — secret-detected')
  })

  it('renders a minimal message for an empty run', () => {
    const text = renderFinalResult(buildFinalResult({ summary: 'done', toolsRead: [], writes: [] }))
    expect(text).toBe('done')
  })
})

describe('failure rendering (AC-4)', () => {
  it('never claims "done" on a save failure', () => {
    const text = renderSaveFailure('disk full')
    expect(text).toContain('disk full')
    expect(text).not.toMatch(/\bdone\b/i)
  })

  it('names checkpoint_failed on a save failure and does not claim a kept workspace (AC-3, AC-4)', () => {
    const text = renderSaveFailure('disk full')
    expect(text).toContain('checkpoint_failed')
    expect(text).not.toContain('workspace is kept')
  })

  it('never claims "done" on an upload failure', () => {
    const text = renderPublishFailure('slack 503')
    expect(text).toContain('slack 503')
    expect(text).toContain("not claiming it's done")
  })
})
