import { describe, expect, it, vi } from 'vitest'
import { FakeConversationPublisher, makeChannelMessage } from '@learnn/shared/test-utils'
import type { RunCheckpoint, RunCheckpointRepository } from '@learnn/shared'
import { FakeManagedAgentsSdk } from '@learnn/execution/test-utils'
import { ManagedAgentsSandboxProvider } from '@learnn/execution'
import { RunControl } from '../continuation.js'
import { conversationGroup, type Queue, type QueueEnvelope, type QueueMessage } from '../queue.js'
import { createWorker, type WorkerCore } from '../worker.js'

class MemoryCheckpoints implements RunCheckpointRepository {
  readonly items = new Map<string, RunCheckpoint>()
  async get(conversation: string, runId: string) {
    return this.items.get(`${conversation}#${runId}`)
  }
  async put(c: RunCheckpoint) {
    this.items.set(`${c.conversation}#${c.runId}`, c)
  }
  async delete(conversation: string, runId: string) {
    this.items.delete(`${conversation}#${runId}`)
  }
  async forConversation(conversation: string) {
    return [...this.items.values()].filter(checkpoint => checkpoint.conversation === conversation)
  }
}

const message = makeChannelMessage({ eventId: 'Ev1', threadTs: '1.1' })
const group = conversationGroup(message)
const event = (m: QueueMessage) => ({ Records: [{ body: JSON.stringify(m) }] as never })
const queued: QueueMessage = { kind: 'message', source: 'app_mention', message }

function setup(over: Partial<WorkerCore> = {}, sendFails = false, finish = false) {
  const clock = { t: 0 }
  const sdk = new FakeManagedAgentsSdk()
  const checkpoints = new MemoryCheckpoints()
  const publisher = new FakeConversationPublisher()
  const sent: QueueEnvelope[] = []
  const queue: Queue = {
    send: async e => {
      if (sendFails) throw new Error('sqs down')
      sent.push(e)
    },
  }
  const control = new RunControl({
    checkpoints,
    now: () => clock.t,
    sleep: async ms => void (clock.t += ms),
    pollMs: 10,
  })
  const provider = new ManagedAgentsSandboxProvider({
    sdk,
    resolveMount: async () => ({ commit: 'c', skills: [] }),
    continuation: control,
  })
  const dispatched: string[] = []
  const worker = createWorker({
    dispatch: async () => {
      const { jobId } = await provider.startJob({
        channelId: 'C',
        repo: 'o/r',
        prompt: 'go',
        thread: 'T/C/1.1',
      })
      dispatched.push(jobId)
      if (finish) {
        sdk.emitConnectorCall(jobId, 'call', 'crm__get', {})
        sdk.completeTurn(jobId)
      }
      for await (const _ of provider.events(jobId)) void _
    },
    hooks: { processChange: async () => {}, isActiveThread: async () => true } as never,
    stop: async () => {},
    rawEvents: {} as never,
    chat: { publisher, progress: {} as never },
    marginMs: 100,
    now: () => clock.t,
    continuation: { control, checkpoints, provider, queue },
    ...over,
  })
  return { worker, sdk, checkpoints, publisher, sent, dispatched, clock }
}

describe('worker deadline with a managed-agents run', () => {
  it.each(['stop', 'continuation'])(
    'ends an ordinary run after exclusive cutover via %s',
    async trigger => {
      let exclusive = false
      const resume = vi.fn(async () => ({ status: 'completed' as const, answeredToolIds: [] }))
      const interrupt = vi.fn(async () => {})
      const { worker, checkpoints, sent, dispatched } = setup({
        canStop: async () => true,
        personal: {
          channelEnabled: async () => exclusive,
          stop: async () => {},
        },
        resume: {
          maxRunMs: 60_000,
          now: () => 1000,
          resume: { resume, interrupt, proposeMemory: () => undefined },
        },
      })
      const context = { getRemainingTimeInMillis: () => 150 }
      await worker(event(queued), context)
      const continuation = sent[0]!.message
      expect(checkpoints.items.size).toBe(1)

      exclusive = true
      if (trigger === 'stop') {
        await worker(
          event({ ...queued, message: { ...message, text: 'stop', eventId: 'Ev2' } }),
          context,
        )
        expect(interrupt).toHaveBeenCalledWith(message.channelId, dispatched[0])
        expect(checkpoints.items.size).toBe(0)
      }
      await worker(event(continuation), context)

      expect(resume).not.toHaveBeenCalled()
      expect(interrupt).toHaveBeenCalledExactlyOnceWith(message.channelId, dispatched[0])
      expect(checkpoints.items.size).toBe(0)
    },
  )

  it('checkpoints the run and enqueues exactly one continuation in the conversation group (AC1)', async () => {
    const { worker, checkpoints, publisher, sent, dispatched } = setup()
    await worker(event(queued), { getRemainingTimeInMillis: () => 150 })

    const runId = `run-${dispatched[0]}`
    expect(checkpoints.items.get(`${group}#${runId}`)).toMatchObject({
      conversation: group,
      runId,
      sessionId: dispatched[0],
      oneShot: { repo: 'o/r', commit: 'c' },
      continuation: 1,
      posted: false,
      cursor: expect.any(String),
    })
    expect(sent).toEqual([
      {
        message: { kind: 'continue', message, runId, n: 1 },
        groupId: group,
        deduplicationId: `continue:${runId}:1`,
      },
    ])
    expect(publisher.replies).toEqual([])
  })

  it('removes a tool checkpoint when the run ends in its first invocation', async () => {
    const { worker, sdk, sent, checkpoints } = setup({}, false, true)
    await worker(event(queued), { getRemainingTimeInMillis: () => 60_000 })
    expect(sdk.toolResults).toHaveLength(1)
    expect(sent).toEqual([])
    expect(checkpoints.items.size).toBe(0)
  })

  it('throws when the continuation cannot be sent, so SQS redelivers', async () => {
    const { worker } = setup({}, true)
    await expect(worker(event(queued), { getRemainingTimeInMillis: () => 150 })).rejects.toThrow(
      'sqs down',
    )
  })

  it('enqueues nothing when the run ends before the deadline', async () => {
    const { worker, sent, publisher } = setup({ dispatch: async () => {} })
    await worker(event(queued), { getRemainingTimeInMillis: () => 60_000 })
    expect(sent).toEqual([])
    expect(publisher.replies).toEqual([])
  })
})
