import { ConnectorStateStore, WorkQueue } from '@learnn/connectors'
import { openTestDb } from '@learnn/shared/test-utils'
import { expect, it, vi } from 'vitest'
import { resilient, trackerFor } from '../resilient.js'

const linear = { owner: 'o', name: 'lin' }
const github = { owner: 'o', name: 'gh' }
const config = {
  tracker: 'github' as const,
  channels: [
    { channelId: 'C1', repo: 'o/lin', tracker: 'linear' },
    { channelId: 'C2', repo: 'o/gh', tracker: 'github' },
  ],
}

it('F8: a down linear binding does not block the github one; notice names linear', async () => {
  vi.useFakeTimers()
  const db = openTestDb()
  const connectors = { state: new ConnectorStateStore(db), queue: new WorkQueue(db) }
  const notify = vi.fn()
  const strictApi = {
    listIssues: async (repo: { name: string }) => {
      if (repo.name === 'lin') throw new Error('boom')
      return { ok: true as const, value: [] }
    },
    getIssue: async () => ({ ok: true as const, value: null }),
  }
  const api = resilient({
    strictApi: strictApi as never,
    connectors,
    refs: {} as never,
    notify,
    trackerOf: trackerFor(config as never),
  })
  const pending = api.listIssues(linear)
  await vi.runAllTimersAsync()
  const down = await pending
  expect(down.ok).toBe(false)
  expect(notify).toHaveBeenCalledWith(expect.objectContaining({ connector: 'linear' }))
  expect(connectors.state.isBlocked('linear')).toBe(true)
  expect(connectors.state.isBlocked('github')).toBe(false)
  expect((await api.listIssues(github)).ok).toBe(true)
})
