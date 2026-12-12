import { expect, it } from 'vitest'
import { run } from './sandbox-honesty-fixture.js'

it('K1 edits one anchor through verified publication and completion', async () => {
  const { delivered, published } = await run(['first', '', ' tail'], 'completed')
  expect(published).toBe(true)
  const phases = delivered.map(({ verified, published }) => [verified, published])
  expect(phases).toEqual([
    [false, false],
    [false, false],
    [false, false],
    [true, false],
    [true, true],
  ])
  for (const edit of delivered.slice(0, -1)) {
    for (const field of edit.fields)
      expect(field).not.toMatch(/\b(?:done|complete|completed|success)\b/i)
  }
  for (const field of delivered[1]!.fields) expect(field).toContain('first')
  for (const field of delivered[2]!.fields) expect(field).toContain('first tail')
  for (const field of delivered[3]!.fields) expect(field).toBe('first tail')
  for (const field of delivered[4]!.fields) expect(field).toMatch(/first tail[\s\S]*complete/i)
})

it.each(['failed', 'stopped'] as const)('K2 skips empty output before %s', async status => {
  const { attempted, delivered, verified, published, writes } = await run([''], status)
  expect(attempted).toEqual(delivered)
  expect(writes).toEqual([])
  expect(delivered.map(e => e.phase)).toEqual(['startup', 'terminal'])
  expect(delivered).toHaveLength(2)
  expect(verified || published).toBe(false)
  for (const field of delivered[1]!.fields) {
    expect(field).toMatch(status === 'failed' ? /interrupt/i : /stopped/i)
    expect(field).not.toMatch(/\b(?:done|completed?|success|succeeded)\b/i)
  }
})

it('K2 publishes the verified empty summary before completion', async () => {
  const { attempted, delivered, writes } = await run(['', ''], 'completed')
  expect(attempted).toEqual(delivered)
  expect(writes).toEqual(['manifests', 'published_results'])
  expect(delivered.map(e => [e.phase, e.verified, e.published])).toEqual([
    ['startup', false, false],
    ['terminal', true, false],
    ['terminal', true, true],
  ])
  const summary = 'The run finished with no structured output to report.'
  for (const field of delivered[1]!.fields) expect(field).toBe(summary)
  for (const field of delivered[2]!.fields) expect(field).toBe(summary + '\n\nRun complete.')
})

it.each(['failed', 'stopped'] as const)('K2 retains partial output on %s', async status => {
  const { attempted, delivered, writes, published, verified } = await run(
    ['draft 19', '', ' in hand'],
    status,
  )
  expect(attempted).toEqual(delivered)
  expect(writes).toEqual([])
  expect(published || verified).toBe(false)
  expect(delivered.map(e => e.phase)).toEqual(['startup', 'preview', 'preview', 'terminal'])
  for (const edit of delivered)
    for (const field of edit.fields)
      expect(field).not.toMatch(/\b(?:done|complete|completed|success|succeeded)\b/i)
  for (const edit of delivered.slice(2))
    for (const field of edit.fields) expect(field).toContain('draft 19 in hand')
  for (const field of delivered.at(-1)!.fields)
    expect(field).toMatch(status === 'failed' ? /interrupt/i : /stopped/i)
})
