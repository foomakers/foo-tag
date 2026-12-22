import { expect, it } from 'vitest'
import { FakeConversationPublisher, makeChannelMessage } from '@learnn/shared/test-utils'
import type { ChannelMessage } from '@learnn/shared'
import { TOO_LONG_TEXT } from '../deadline.js'
import { createWorker, type WorkerCore } from '../worker.js'
import type { QueueMessage } from '../queue.js'

function core(over: Partial<WorkerCore>) {
  const publisher = new FakeConversationPublisher()
  const stopped: ChannelMessage[] = []
  const worker = createWorker({
    dispatch: async () => {},
    hooks: { processChange: async () => {}, isActiveThread: async () => true } as never,
    stop: async m => void stopped.push(m),
    rawEvents: {} as never,
    chat: { publisher, progress: {} as never },
    marginMs: 100,
    ...over,
  })
  return { worker, publisher, stopped }
}

const event = (m: QueueMessage) => ({ Records: [{ body: JSON.stringify(m) }] as never })
const message = makeChannelMessage({ eventId: 'Ev1', threadTs: '1.1' })
const queued: QueueMessage = { kind: 'message', source: 'app_mention', message }

it('stops a run nearing the deadline and replies "run too long" in the thread (AC5)', async () => {
  const { worker, publisher, stopped } = core({ dispatch: () => new Promise(() => {}) })
  await worker(event(queued), { getRemainingTimeInMillis: () => 150 })
  expect(stopped).toEqual([expect.objectContaining({ eventId: 'Ev1' })])
  expect(publisher.replies).toEqual([
    { channelId: message.channelId, threadTs: '1.1', text: TOO_LONG_TEXT },
  ])
})

it('replies nothing extra when the run finishes in time', async () => {
  const { worker, publisher, stopped } = core({})
  await worker(event(queued), { getRemainingTimeInMillis: () => 60_000 })
  expect(stopped).toEqual([])
  expect(publisher.replies).toEqual([])
})
