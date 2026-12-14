import { describe, it, expect } from 'vitest'
import { openTestDb } from '@learnn/shared/test-utils'
// source imports: never resolve through the git-ignored integrity dist build
import { runIntegrityMigrations } from '../../../../integrity/src/save/schema.js'
import { runOnce } from '../../../../integrity/src/save/once.js'
import { ConnectorError } from '../../retry/classify.js'
import { runConnectorMigrations, ConnectorStateStore } from '../../state/connector-state.js'
import { WorkQueue } from '../../queue/work-queue.js'
import { submitWork, type ResumeDeps } from '../resume.js'

const retry = { sleep: async () => {}, random: () => 0, now: () => 0 }
const policy = { baseMs: 10, factor: 2, maxAttempts: 3, maxDelayMs: 100 }

function setup(write: (payload: string) => Promise<void>) {
  const db = openTestDb()
  runIntegrityMigrations(db)
  runConnectorMigrations(db)
  const deps: ResumeDeps = {
    state: new ConnectorStateStore(db),
    queue: new WorkQueue(db),
    handler: async payload => {
      const out = await runOnce(db, payload, { runId: 'r1', type: 'write' }, () => write(payload))
      return out.executed ? undefined : out.reason === 'blocked' ? 'blocked' : undefined
    },
    notify: () => {},
    policy,
    retry,
  }
  return deps
}

describe('at-most-once across withRetry (r0-1)', () => {
  it('r0-1.W2 write lands, response lost (network error): retried handler does not apply it twice', async () => {
    const remote: string[] = []
    let first = true
    const deps = setup(async p => {
      remote.push(p)
      if (first) {
        first = false
        throw new TypeError('fetch failed')
      }
    })
    await submitWork('github', 'k1', deps)
    expect(remote).toEqual(['k1'])
    expect(deps.queue.blocked('github')).toBe(1)
  })

  it.each([502, 504])(
    'r0-1.C3 write lands then ConnectorError(%i): retried handler does not apply it twice',
    async status => {
      const remote: string[] = []
      let first = true
      const deps = setup(async p => {
        remote.push(p)
        if (first) {
          first = false
          throw new ConnectorError(status)
        }
      })
      await submitWork('github', 'k1', deps)
      expect(remote).toEqual(['k1'])
      expect(deps.queue.blocked('github')).toBe(1)
    },
  )
})
