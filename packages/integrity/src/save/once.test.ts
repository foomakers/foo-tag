import { describe, it, expect } from 'vitest'
import { openTestDb } from '@learnn/shared/test-utils'
import { runIntegrityMigrations } from './schema.js'
import { runOnce, unblockOperation } from './once.js'

const meta = { runId: 'r1', type: 'write' }
function freshDb() {
  const db = openTestDb()
  runIntegrityMigrations(db)
  return db
}

describe('runOnce', () => {
  it('executes once; a second call with the same key does not re-execute', async () => {
    const db = freshDb()
    let calls = 0
    const write = async () => ++calls
    expect(await runOnce(db, 'k', meta, write)).toEqual({ executed: true, value: 1 })
    expect(await runOnce(db, 'k', meta, write)).toEqual({ executed: false, reason: 'already-done' })
    expect(calls).toBe(1)
  })

  it('a rejected write releases the key so a retry can run', async () => {
    const db = freshDb()
    const rejection = Object.assign(new Error('503'), { status: 503 })
    await expect(runOnce(db, 'k', meta, async () => Promise.reject(rejection))).rejects.toThrow(
      '503',
    )
    expect(await runOnce(db, 'k', meta, async () => 'ok')).toEqual({ executed: true, value: 'ok' })
  })

  it('a key left started (crash mid-write) blocks until unblocked', async () => {
    const db = freshDb()
    db.prepare(
      `INSERT INTO operation_keys (key, run_id, status) VALUES ('k', 'r1', 'started')`,
    ).run()
    let calls = 0
    const write = async () => ++calls
    expect(await runOnce(db, 'k', meta, write)).toEqual({ executed: false, reason: 'blocked' })
    expect(calls).toBe(0)
    unblockOperation(db, 'k')
    expect(await runOnce(db, 'k', meta, write)).toEqual({ executed: true, value: 1 })
  })
})
