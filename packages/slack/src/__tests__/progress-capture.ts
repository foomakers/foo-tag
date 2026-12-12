import type { App } from '@slack/bolt'
import { expect, vi } from 'vitest'
import { BoltProgressSink } from '../publish/progress-sink.js'

export const operations = ['open', 'update'] as const
export const limits = [3000, 40000] as const
export const marker = '…(earlier output truncated)\n'

interface Payload {
  text: string
  blocks: { text: { text: string } }[]
}

export async function capture(operation: (typeof operations)[number], text: string) {
  const postMessage = vi.fn(async (_payload: Payload) => ({ ts: '2.1' }))
  const update = vi.fn(async (_payload: Payload) => {})
  const app = { client: { chat: { postMessage, update } } } as unknown as App
  const sink = new BoltProgressSink(app)
  const target = { channelId: 'C1', threadTs: '1.1' }
  if (operation === 'open') {
    expect(await sink.open(target, text)).toBe('2.1')
    expect(update).not.toHaveBeenCalled()
  } else {
    await sink.update(target, '2.1', text)
    expect(postMessage).not.toHaveBeenCalled()
  }
  const calls = operation === 'open' ? postMessage.mock.calls : update.mock.calls
  expect(calls).toHaveLength(1)
  const payload = calls[0]![0]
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
