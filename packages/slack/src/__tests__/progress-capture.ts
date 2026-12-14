import { expect } from 'vitest'
import { recordingProgress } from '../test-utils/index.js'

export const operations = ['open', 'update'] as const
export const limits = [3000, 40000] as const
export const marker = '…(earlier output truncated)\n'

export async function capture(operation: (typeof operations)[number], text: string) {
  const { progress, posts, updates } = recordingProgress()
  const target = { channelId: 'C1', threadTs: '1.1' }
  if (operation === 'open') {
    expect(await progress.open(target, text)).toBe('2.1')
    expect(updates).toHaveLength(0)
  } else {
    await progress.update(target, '2.1', text)
    expect(posts).toHaveLength(0)
  }
  const calls = operation === 'open' ? posts : updates
  expect(calls).toHaveLength(1)
  const payload = calls[0]!
  expect(payload).toMatchObject(
    operation === 'open' ? { channel: 'C1', thread_ts: '1.1' } : { channel: 'C1', ts: '2.1' },
  )
  expect(payload.blocks).toHaveLength(1)
  const fields = { 3000: payload.blocks[0]!.text.text, 40000: payload.text }
  for (const limit of limits) {
    expect(fields[limit].length).toBeLessThanOrEqual(limit)
    expect(fields[limit].isWellFormed(), 'well-formed at ' + limit).toBe(true)
  }
  return fields
}
