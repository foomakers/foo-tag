import { describe, it, expect } from 'vitest'
import { runOnce, unblockOperation } from './once.js'
import { openTestDb, integrityStore, runIntegrityMigrations } from '@learnn/storage-sqlite'

const meta = { runId: 'r1', type: 'write' }
function freshDb() {
  const db = openTestDb()
  runIntegrityMigrations(db)
  return db
}

describe('runOnce', () => {
  it('executes once; a second call with the same key does not re-execute', async () => {
    const db = freshDb()
    const store = integrityStore(db)
    let calls = 0
    const write = async () => ++calls
    expect(await runOnce(store, 'k', meta, write)).toEqual({ executed: true, value: 1 })
    expect(await runOnce(store, 'k', meta, write)).toEqual({
      executed: false,
      reason: 'already-done',
    })
    expect(calls).toBe(1)
  })

  it('a rejected write releases the key so a retry can run', async () => {
    for (const status of [400, 401, 403, 429]) {
      const db = freshDb()
      const store = integrityStore(db)
      const rejection = Object.assign(new Error(`${status}`), { status })
      await expect(
        runOnce(store, 'k', meta, async () => Promise.reject(rejection)),
      ).rejects.toThrow(`${status}`)
      expect(await runOnce(store, 'k', meta, async () => 'ok')).toEqual({
        executed: true,
        value: 'ok',
      })
    }
  })

  it('a key left started (crash mid-write) blocks until unblocked', async () => {
    const db = freshDb()
    const store = integrityStore(db)
    db.prepare(
      `INSERT INTO operation_keys (key, run_id, status) VALUES ('k', 'r1', 'started')`,
    ).run()
    let calls = 0
    const write = async () => ++calls
    expect(await runOnce(store, 'k', meta, write)).toEqual({ executed: false, reason: 'blocked' })
    expect(calls).toBe(0)
    await unblockOperation(store, 'k')
    expect(await runOnce(store, 'k', meta, write)).toEqual({ executed: true, value: 1 })
  })

  it('with detail, an operations row exists before the write and is settled after', async () => {
    const db = freshDb()
    const store = integrityStore(db)
    const rows = () => db.prepare(`SELECT status, detail FROM operations`).all()
    let during: unknown
    await runOnce(store, 'k', { ...meta, detail: 'id=abc' }, async () => {
      during = rows()
      return 1
    })
    expect(during).toEqual([{ status: 'started', detail: 'id=abc' }])
    expect(rows()).toEqual([{ status: 'verified', detail: 'id=abc' }])
  })

  it('with detail, a definitely rejected write settles the same row as failed', async () => {
    const db = freshDb()
    const store = integrityStore(db)
    await expect(
      runOnce(store, 'k', { ...meta, detail: 'id=abc' }, async () =>
        Promise.reject(Object.assign(new Error('x'), { status: 422 })),
      ),
    ).rejects.toThrow('x')
    expect(db.prepare(`SELECT status, detail FROM operations`).all()).toEqual([
      { status: 'failed', detail: 'id=abc' },
    ])
  })

  it('with detail, an unknown outcome leaves the row started like its key', async () => {
    const db = freshDb()
    const store = integrityStore(db)
    await expect(
      runOnce(store, 'k', { ...meta, detail: 'id=abc' }, async () =>
        Promise.reject(new Error('x')),
      ),
    ).rejects.toThrow('x')
    expect(db.prepare(`SELECT status, detail FROM operations`).all()).toEqual([
      { status: 'started', detail: 'id=abc' },
    ])
    expect(db.prepare(`SELECT status FROM operation_keys`).all()).toEqual([{ status: 'started' }])
  })
})
