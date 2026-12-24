import { describe, expect, it, vi } from 'vitest'
import { FakeConversationPublisher, makeChannelMessage } from '@learnn/shared/test-utils'
import { createWorker, type WorkerCore } from '../../lambda/worker.js'
import { InMemoryStopStore } from '../stop.js'

const sqs = (text: string, userId = 'U_HUMAN') => ({
  Records: [
    {
      body: JSON.stringify({
        kind: 'message',
        source: 'app_mention',
        message: makeChannelMessage({ eventId: 'e1', threadTs: '1.1', text, userId }),
      }),
    },
  ] as never,
})
const context = { getRemainingTimeInMillis: () => 600_000 }

function setup(isDockerPi = true) {
  const stops = new InMemoryStopStore()
  const publisher = new FakeConversationPublisher()
  const dispatch = vi.fn(async () => {})
  const worker = createWorker({
    dispatch,
    chat: { publisher } as never,
    canStop: async (message: { userId: string }) => message.userId === 'U_HUMAN',
    runner: { stops, isDockerPi: () => isDockerPi },
  } as unknown as WorkerCore)
  return { stops, dispatch, worker, publisher }
}

describe('worker stop for docker-pi runs', () => {
  it('records the stop for the runner and does not dispatch', async () => {
    const { stops, dispatch, worker } = setup()
    await worker(sqs('stop'), context)
    expect(await stops.pending()).toHaveLength(1)
    expect(dispatch).not.toHaveBeenCalled()
  })

  it('ignores an unauthorized stop and other providers', async () => {
    const a = setup()
    await a.worker(sqs('stop', 'U_OTHER'), context)
    expect(await a.stops.pending()).toHaveLength(0)
    expect(a.dispatch).toHaveBeenCalledTimes(1)
    const b = setup(false)
    await b.worker(sqs('stop'), context)
    expect(await b.stops.pending()).toHaveLength(0)
  })
})
