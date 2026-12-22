import { describe, it, expect } from 'vitest'
// source imports: never resolve through the git-ignored integrity dist build
import { runOnce } from '../../../../integrity/src/save/once.js'
import { drainQueue, submitWork, type ResumeDeps } from '../../resume/resume.js'
import {
  openTestDb,
  runIntegrityMigrations,
  integrityStore,
  SqliteConnectorState,
  SqliteWorkQueue,
  runConnectorMigrations,
} from '@learnn/storage-sqlite'

const retry = { sleep: async () => {}, random: () => 0, now: () => 0 }
const policy = { baseMs: 10, factor: 2, maxAttempts: 3, maxDelayMs: 100 }

function freshDb() {
  const db = openTestDb()
  runIntegrityMigrations(db)
  runConnectorMigrations(db)
  return db
}

/** A restarted process: new store objects over the same durable database. */
const restarted = async (
  db: ReturnType<typeof freshDb>,
  handler: ResumeDeps['handler'],
): Promise<ResumeDeps> => {
  const queue = new SqliteWorkQueue(db)
  await queue.recoverRunning() // process start
  return { state: new SqliteConnectorState(db), queue, handler, notify: () => {}, policy, retry }
}

const running = (db: ReturnType<typeof freshDb>) =>
  (
    db.prepare(`SELECT COUNT(*) AS n FROM connector_queue WHERE status = 'running'`).get() as {
      n: number
    }
  ).n

describe('restart recovery of an interrupted queue item (r1-5, AC-5)', () => {
  it('r1-5.W1 a row left running by a crash does not wedge the connector: b and c are handled, queue drains', async () => {
    const db = freshDb()
    const before = new SqliteWorkQueue(db)
    await before.enqueue('github', 'a')
    await before.enqueue('github', 'b')
    expect((await before.claim('github'))?.payload).toBe('a') // process dies mid-item
    const calls: string[] = []
    const deps = await restarted(db, async p => {
      calls.push(p)
    })
    await submitWork('github', 'c', deps)
    await drainQueue('github', deps)
    expect(calls).toEqual(expect.arrayContaining(['b', 'c']))
    expect(await deps.queue.depth('github')).toBe(0)
    expect(running(db)).toBe(0)
  })

  it('r1-5.I1 interrupted write whose runOnce key is started: recovered item is blocked, never re-applied; b and c run', async () => {
    const db = freshDb()
    const before = new SqliteWorkQueue(db)
    await before.enqueue('github', 'a')
    await before.enqueue('github', 'b')
    await before.claim('github')
    await runOnce(integrityStore(db), 'a', { runId: 'r1', type: 'write' }, async () => {
      throw Object.assign(new Error('connection lost mid-write'), { status: 503 })
    }).catch(() => undefined) // write may have landed: key stays 'started'
    const remote: string[] = []
    const deps = await restarted(db, async payload => {
      const out = await runOnce(
        integrityStore(db),
        payload,
        { runId: 'r2', type: 'write' },
        async () => {
          remote.push(payload)
        },
      )
      return out.executed ? undefined : out.reason === 'blocked' ? 'blocked' : undefined
    })
    await submitWork('github', 'c', deps)
    await drainQueue('github', deps)
    expect([...remote].sort()).toEqual(['b', 'c'])
    expect(await deps.queue.blocked('github')).toBe(1)
    expect(await deps.queue.depth('github')).toBe(0)
    expect(running(db)).toBe(0)
  })

  it('r1-5.C1 control: restart with nothing interrupted drains in order', async () => {
    const db = freshDb()
    const before = new SqliteWorkQueue(db)
    await before.enqueue('github', 'a')
    await before.enqueue('github', 'b')
    const calls: string[] = []
    const deps = await restarted(db, async p => {
      calls.push(p)
    })
    await drainQueue('github', deps)
    expect(calls).toEqual(['a', 'b'])
    expect(await deps.queue.depth('github')).toBe(0)
  })

  it('r1-5.C2 control: a live drainer is still exclusive (second claim refused while one runs)', async () => {
    const db = freshDb()
    const q = new SqliteWorkQueue(db)
    await q.enqueue('github', 'a')
    await q.enqueue('github', 'b')
    expect((await q.claim('github'))?.payload).toBe('a')
    expect(await q.claim('github')).toBeUndefined()
    expect(running(db)).toBe(1)
  })
})
