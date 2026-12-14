import { expect, it, vi } from 'vitest'
import type { App } from '@slack/bolt'
import { BoltSlackPublisher } from '../transport.js'

const post = (broadcast?: boolean) => {
  const postMessage = vi.fn(async () => ({}))
  const publisher = new BoltSlackPublisher({ client: { chat: { postMessage } } } as unknown as App)
  const reply = { channelId: 'C1', threadTs: '1.1', text: 'hi', ...(broadcast && { broadcast }) }
  return { postMessage, send: () => publisher.publishInThread(reply) }
}

it('broadcasts a #49 proposal to the channel without unfurls or blocks', async () => {
  const { postMessage, send } = post(true)
  await send()
  expect(postMessage).toHaveBeenCalledWith({
    channel: 'C1',
    thread_ts: '1.1',
    reply_broadcast: true,
    text: 'hi',
    unfurl_links: false,
    unfurl_media: false,
  })
})

it('keeps a plain reply inside the thread with blocks', async () => {
  const { postMessage, send } = post()
  await send()
  const [arg] = postMessage.mock.calls[0] as unknown as [Record<string, unknown>]
  expect(arg).toMatchObject({ reply_broadcast: false, blocks: expect.any(Array) })
  expect(arg).not.toHaveProperty('unfurl_links')
})
