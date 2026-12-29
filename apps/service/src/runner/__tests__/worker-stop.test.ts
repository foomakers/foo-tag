import { describe, expect, it, vi } from 'vitest'
import { FakeConversationPublisher, makeChannelMessage } from '@learnn/shared/test-utils'
import { createWorker, type WorkerCore } from '../../lambda/worker.js'
import { jobKey } from '@learnn/session'
import { openSqliteStorage } from '@learnn/storage-sqlite'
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

function setup(
  isDockerPi: boolean | (() => Promise<boolean>) = true,
  over: Partial<WorkerCore> = {},
) {
  const stops = new InMemoryStopStore()
  const publisher = new FakeConversationPublisher()
  const dispatch = vi.fn(async () => {})
  const worker = createWorker({
    dispatch,
    chat: { publisher } as never,
    canStop: async (message: { userId: string }) => message.userId === 'U_HUMAN',
    runner: {
      stops,
      isDockerPi: typeof isDockerPi === 'function' ? isDockerPi : () => isDockerPi,
    },
    ...over,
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

  it('asks where the sandbox of that thread runs', async () => {
    const isDockerPi = vi.fn(async () => true)
    const { stops, worker } = setup(isDockerPi)
    await worker(sqs('stop'), context)
    const { teamId, channelId } = makeChannelMessage()
    expect(isDockerPi).toHaveBeenCalledWith({ teamId, channelId, threadTs: '1.1' })
    expect(await stops.pending()).toHaveLength(1)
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

  it('the next request does not continue the stopped sandbox, even before the runner polls (#165)', async () => {
    const store = openSqliteStorage().ports.execution.threadSandboxes
    const { teamId, channelId } = makeChannelMessage()
    const conversation = jobKey({ teamId, channelId, threadTs: '1.1' })
    const sandbox = { sandboxId: 'box', state: 'idle', startedAt: 1, results: [] } as const
    await store.put({ conversation, agent: 'pi', ...sandbox })
    const { worker } = setup(true, { sandboxes: { store } })
    await worker(sqs('stop'), context)
    expect(await store.get(conversation)).toMatchObject({ state: 'stopped' })
  })

  it.each([
    ['idle', /idle sandbox/i, /resume/],
    ['active', /resume/, /idle sandbox/i],
  ] as const)('stop on an %s sandbox says what it did (#165)', async (state, says, never) => {
    const store = openSqliteStorage().ports.execution.threadSandboxes
    const { teamId, channelId } = makeChannelMessage()
    const conversation = jobKey({ teamId, channelId, threadTs: '1.1' })
    const snapshot = {
      ...{ environmentId: 'e1', agent: 'pi', provider: 'anthropic', model: 'm' },
      ...{ setupScript: '', variables: [] },
    } as const
    const sandbox = { sandboxId: 'box', startedAt: Date.now(), results: [], snapshot }
    await store.put({ conversation, agent: 'pi', state, ...sandbox })
    const { stops, worker, publisher } = setup(true, { sandboxes: { store } })
    await worker(sqs('stop'), context)
    expect(await stops.pending()).toHaveLength(1)
    expect(publisher.replies).toHaveLength(1)
    expect(publisher.replies[0]!.text).toMatch(says)
    expect(publisher.replies[0]!.text).not.toMatch(never)
  })
})
