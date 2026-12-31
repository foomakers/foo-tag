import { describe, it, expect } from 'vitest'
import { ConnectorError } from '../../retry/classify.js'
import { testTempDir } from '../../__tests__/temp-dir.js'
import { join } from 'node:path'
// source imports: never resolve through the git-ignored integrity dist build
import { runOnce } from '../../../../integrity/src/save/once.js'
import {
  drainQueue,
  probeAndResume,
  submitWork,
  type ConnectorNotice,
  type ResumeDeps,
} from '../resume.js'
import {
  openDb,
  type Db,
  openTestDb,
  runIntegrityMigrations,
  integrityStore,
  SqliteConnectorState,
  SqliteWorkQueue,
  runConnectorMigrations,
} from '@learnn/storage-sqlite'

const retry = { sleep: async () => {}, random: () => 0, now: () => 0 }
const policy = { baseMs: 10, factor: 2, maxAttempts: 3, maxDelayMs: 100 }

function setup(db: Db, handler: ResumeDeps['handler']) {
  runConnectorMigrations(db)
  const notices: ConnectorNotice[] = []
  const deps: ResumeDeps = {
    state: new SqliteConnectorState(db),
    queue: new SqliteWorkQueue(db),
    handler,
    notify: n => notices.push(n),
    policy,
    retry,
  }
  return { deps, notices }
}

describe('transient outage (AC-1..3)', () => {
  it('retries, then marks unavailable, notifies once and keeps the work queued', async () => {
    let calls = 0
    const { deps, notices } = setup(openTestDb(), async () => {
      calls++
      throw new ConnectorError(503)
    })
    const r = await submitWork('github', 'job', deps)
    expect(calls).toBe(3)
    expect(r).toEqual({ done: 0, stoppedBy: 'transient-timeout' })
    expect(await deps.state.get('github')).toMatchObject({
      status: 'unavailable',
      reason: 'transient-timeout',
    })
    expect(notices).toEqual([
      { connector: 'github', event: 'unavailable', reason: 'transient-timeout' },
    ])
    expect(await deps.queue.depth('github')).toBe(1)
  })

  it('recovers: probe success → available, notified, queue resumed', async () => {
    let up = false
    const ran: string[] = []
    const { deps, notices } = setup(openTestDb(), async p => {
      if (!up) throw new ConnectorError(503)
      ran.push(p)
    })
    await submitWork('github', 'a', deps)
    await submitWork('github', 'b', deps)
    expect(ran).toEqual([])
    expect(
      await probeAndResume('github', async () => Promise.reject(new ConnectorError(503)), deps),
    ).toEqual({
      done: 0,
      stoppedBy: 'transient-timeout',
    })
    up = true
    expect(await probeAndResume('github', async () => 'pong', deps)).toEqual({ done: 2 })
    expect(ran).toEqual(['a', 'b'])
    expect((await deps.state.get('github')).status).toBe('available')
    expect(notices.at(-1)).toEqual({ connector: 'github', event: 'recovered' })
    expect(await deps.queue.depth('github')).toBe(0)
  })
})

describe('revoked key (AC-4)', () => {
  it('blocks immediately, one call, no probe, other connectors unaffected', async () => {
    let calls = 0
    const { deps, notices } = setup(openTestDb(), async () => {
      calls++
      throw new ConnectorError(401)
    })
    await submitWork('github', 'job', deps)
    expect(calls).toBe(1)
    expect(await deps.state.get('github')).toMatchObject({
      status: 'unavailable',
      reason: 'revoked',
    })
    expect(notices).toEqual([{ connector: 'github', event: 'unavailable', reason: 'revoked' }])
    expect(await deps.state.isBlocked('linear')).toBe(false)
    // a later attempt and a probe never touch the revoked key
    expect(await submitWork('github', 'again', deps)).toEqual({
      done: 0,
      stoppedBy: 'blocked-connector',
    })
    expect(
      await probeAndResume('github', async () => Promise.reject(new Error('must not run')), deps),
    ).toEqual({
      done: 0,
      stoppedBy: 'revoked',
    })
    expect(calls).toBe(1)
    expect(await deps.queue.depth('github')).toBe(2)
  })
})

describe('restart recovery (AC-5)', () => {
  it('queue and connector state survive a reopened database and resume', async () => {
    const path = join(testTempDir('rs-'), 'a.db')
    const first = openDb(path)
    try {
      const a = setup(first, async () => Promise.reject(new ConnectorError(503)))
      await submitWork('github', 'job', a.deps)
    } finally {
      first.close()
    }

    const second = openDb(path)
    try {
      const ran: string[] = []
      const b = setup(second, async p => void ran.push(p))
      expect((await b.deps.state.get('github')).reason).toBe('transient-timeout')
      expect(await probeAndResume('github', async () => 'ok', b.deps)).toEqual({ done: 1 })
      expect(ran).toEqual(['job'])
    } finally {
      second.close()
    }
  })
})

describe('at-most-once under retry (contract with integrity)', () => {
  function writeSetup() {
    const db = openTestDb()
    runIntegrityMigrations(db)
    const applied: string[] = []
    let failures = 0
    let failStatus = 429
    const handler: ResumeDeps['handler'] = async key => {
      const out = await runOnce(
        integrityStore(db),
        key,
        { runId: 'r', type: 'write' },
        async () => {
          if (failures > 0) {
            failures--
            throw new ConnectorError(failStatus)
          }
          applied.push(key)
        },
      )
      return out.executed || out.reason === 'already-done' ? undefined : 'blocked'
    }
    return {
      ...setup(db, handler),
      db,
      applied,
      fail: (n: number, status = 429) => {
        failures = n
        failStatus = status
      },
    }
  }

  it('a write rejected with 429 (definite rejection) is retried and applied exactly once', async () => {
    const t = writeSetup()
    t.fail(2)
    await submitWork('github', 'k1', t.deps)
    expect(t.applied).toEqual(['k1'])
  })

  it('a 503 before the write lands (unknown outcome) is applied at most once and blocked', async () => {
    const t = writeSetup()
    t.fail(2, 503)
    await submitWork('github', 'k1', t.deps)
    expect(t.applied.length).toBeLessThanOrEqual(1)
    expect(t.applied).toEqual([])
    expect(await t.deps.queue.blocked('github')).toBe(1)
  })

  it('replaying a done key (restart) never repeats the write', async () => {
    const t = writeSetup()
    await submitWork('github', 'k1', t.deps)
    await submitWork('github', 'k1', t.deps)
    expect(t.applied).toEqual(['k1'])
    expect(await t.deps.queue.depth('github')).toBe(0)
  })

  it('a key left started by a crash is blocked, not replayed', async () => {
    const t = writeSetup()
    t.db
      .prepare(`INSERT INTO operation_keys (key, run_id, status) VALUES ('k1', 'r', 'started')`)
      .run()
    await submitWork('github', 'k1', t.deps)
    expect(t.applied).toEqual([])
    expect(await t.deps.queue.blocked('github')).toBe(1)
    expect(await drainQueue('github', t.deps)).toEqual({ done: 0 })
  })
})
