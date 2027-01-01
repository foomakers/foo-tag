import { expect, it, vi } from 'vitest'
import { openTestDb, sqlitePorts } from '@learnn/storage-sqlite'
import { createWorker, stopPersonalThread, type WorkerCore } from '../worker.js'
import { MemoryPersonalRevocations } from '../../runner/personal-revocations.js'
import { makeChannelMessage } from '@learnn/shared/test-utils'

it.each([false, true])(
  'records a durable personal stop without claiming cleanup (legacy Docker: %s)',
  async legacyDocker => {
    const db = openTestDb()
    try {
      const { integrity } = sqlitePorts(db)
      const revocations = new MemoryPersonalRevocations()
      const message = makeChannelMessage({
        teamId: 't',
        channelId: 'c',
        threadTs: 'thread',
        eventId: 'stop-event',
        text: 'stop',
      })
      const thread = { teamId: 't', channelId: 'c', threadTs: 'thread' }
      const publish = vi.fn(async () => {})
      const dispatch = vi.fn(async () => {})
      const stops = { request: vi.fn(async () => {}) }
      const worker = createWorker({
        hooks: { routeSlackMessage: async () => ({ kind: 'normal', authorized: true }) },
        canStop: async () => true,
        dispatch,
        chat: { publisher: { publishInThread: publish } },
        runner: {
          stops,
          isDockerPi: () => legacyDocker,
        },
        personal: {
          channelEnabled: async () => true,
          stop: (event, target) => stopPersonalThread(integrity, revocations, event, target),
        },
      } as unknown as WorkerCore)
      const event = {
        Records: [{ body: JSON.stringify({ kind: 'message', source: 'app_mention', message }) }],
      } as never
      await worker(event, {} as never)
      const epoch = await revocations.threadEpoch(thread)
      expect(epoch).not.toBe('initial')
      expect(publish).toHaveBeenCalledWith({
        channelId: 'c',
        threadTs: 'thread',
        text: expect.stringContaining('not yet been confirmed'),
      })
      if (legacyDocker) expect(stops.request).toHaveBeenCalledWith(thread)
      else expect(stops.request).not.toHaveBeenCalled()
      await worker(event, {} as never)
      expect(await revocations.threadEpoch(thread)).toBe(epoch)
      expect(dispatch).not.toHaveBeenCalled()
    } finally {
      db.close()
    }
  },
)
