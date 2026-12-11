import { expect, it, vi } from 'vitest'
import type { App } from '@slack/bolt'
import { BoltProgressSink } from './progress-sink.js'

it('keeps the tail in the fallback and section when opening a long progress message', async () => {
  const postMessage = vi.fn(
    async (_args: { text: string; blocks: { text: { text: string } }[] }) => ({ ts: 'anchor' }),
  )
  const sink = new BoltProgressSink({ client: { chat: { postMessage } } } as unknown as App)
  await sink.open({ channelId: 'C1', threadTs: 'root' }, 'x'.repeat(41000) + ' tail')
  const { text, blocks } = postMessage.mock.calls[0]![0]
  expect(text.length).toBeLessThanOrEqual(40000)
  expect(text).toMatch(/ tail$/)
  expect(blocks[0]!.text.text.length).toBeLessThanOrEqual(3000)
  expect(blocks[0]!.text.text).toMatch(/ tail$/)
})
