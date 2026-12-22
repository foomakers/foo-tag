import { describe, it, expect } from 'vitest'
// source imports: never resolve through the git-ignored integrity dist build
import { runOnce } from '../../../../integrity/src/save/once.js'
import { runConnectorMigrations, ConnectorStateStore } from '../../state/connector-state.js'
import { WorkQueue } from '../../queue/work-queue.js'
import { submitWork, type ResumeDeps } from '../resume.js'
import { openTestDb, runIntegrityMigrations, integrityStore } from '@learnn/storage-sqlite'

const retry = { sleep: async () => {}, random: () => 0, now: () => 0 }
const policy = { baseMs: 10, factor: 2, maxAttempts: 3, maxDelayMs: 100 }
const tick = () => new Promise<void>(r => setImmediate(r))

function setup(handler: (db: ReturnType<typeof openTestDb>) => ResumeDeps['handler']) {
  const db = openTestDb()
  runIntegrityMigrations(db)
  runConnectorMigrations(db)
  const deps: ResumeDeps = {
    state: new ConnectorStateStore(db),
    queue: new WorkQueue(db),
    handler: handler(db),
    notify: () => {},
    policy,
    retry,
  }
  return deps
}

const plain = (calls: string[]) => () => async (p: string) => {
  await tick()
  calls.push(p)
}

describe('idempotent dequeue under concurrency (r0-2, T-4)', () => {
  it('r0-2.W1 two concurrent submitWork: each payload handled exactly once', async () => {
    const calls: string[] = []
    const deps = setup(plain(calls))
    await Promise.all([submitWork('github', 'a', deps), submitWork('github', 'b', deps)])
    expect([...calls].sort()).toEqual(['a', 'b'])
    expect(deps.queue.depth('github')).toBe(0)
  })

  it('r0-2.W2 many concurrent submitWork: no payload handled twice', async () => {
    const calls: string[] = []
    const deps = setup(plain(calls))
    const ps = ['a', 'b', 'c', 'd'].map(p => submitWork('github', p, deps))
    await Promise.all(ps)
    expect([...calls].sort()).toEqual(['a', 'b', 'c', 'd'])
    expect(deps.queue.depth('github')).toBe(0)
  })

  it('r0-2.I1 concurrent submitWork + runOnce handler: no phantom blocked, one effect each', async () => {
    const remote: string[] = []
    const deps = setup(db => async payload => {
      const out = await runOnce(
        integrityStore(db),
        payload,
        { runId: 'r1', type: 'write' },
        async () => {
          await tick()
          remote.push(payload)
        },
      )
      return out.executed ? undefined : out.reason === 'blocked' ? 'blocked' : undefined
    })
    await Promise.all([submitWork('github', 'a', deps), submitWork('github', 'b', deps)])
    expect([...remote].sort()).toEqual(['a', 'b'])
    expect(deps.queue.blocked('github')).toBe(0)
    expect(deps.queue.depth('github')).toBe(0)
  })

  it('r0-2.C1 control: sequential submitWork handles each payload once, in order', async () => {
    const calls: string[] = []
    const deps = setup(plain(calls))
    await submitWork('github', 'a', deps)
    await submitWork('github', 'b', deps)
    expect(calls).toEqual(['a', 'b'])
    expect(deps.queue.depth('github')).toBe(0)
  })
})
