import { describe, it, expect } from 'vitest'
import { runOnce, unblockOperation } from './once.js'
import { openTestDb, integrityStore, runIntegrityMigrations } from '@learnn/storage-sqlite'

const meta = { runId: 'r1', type: 'write' }
function freshDb() {
  const db = openTestDb()
  runIntegrityMigrations(db)
  return db
}
const keyStatus = (db: ReturnType<typeof freshDb>, key: string) =>
  (
    db.prepare(`SELECT status FROM operation_keys WHERE key = ?`).get(key) as
      | { status: string }
      | undefined
  )?.status
const httpError = (status: number) => Object.assign(new Error(`HTTP ${status}`), { status })

describe('runOnce: unknown outcome keeps the key started (at-most-once)', () => {
  it('r0-1.W1 network error after the write landed blocks the key; the write is not replayed', async () => {
    const db = freshDb()
    const store = integrityStore(db)
    const effects: string[] = []
    await expect(
      runOnce(store, 'k1', meta, async () => {
        effects.push('k1')
        throw new TypeError('fetch failed')
      }),
    ).rejects.toThrow('fetch failed')
    expect(keyStatus(db, 'k1')).toBe('started')
    const again = await runOnce(store, 'k1', meta, async () => {
      effects.push('k1')
    })
    expect(again).toEqual({ executed: false, reason: 'blocked' })
    expect(effects).toEqual(['k1'])
  })

  it('r0-1.B1 a non-Error throw and a non-numeric status are unknown outcomes', async () => {
    const db = freshDb()
    const store = integrityStore(db)
    await expect(runOnce(store, 'a', meta, async () => Promise.reject('boom'))).rejects.toBe('boom')
    await expect(
      runOnce(store, 'b', meta, async () =>
        Promise.reject(Object.assign(new Error('x'), { status: '503' })),
      ),
    ).rejects.toThrow('x')
    expect([keyStatus(db, 'a'), keyStatus(db, 'b')]).toEqual(['started', 'started'])
  })

  it('r0-1.W3 an unknown-outcome key stays blocked until an admin unblocks it, then runs once', async () => {
    const db = freshDb()
    const store = integrityStore(db)
    await expect(
      runOnce(store, 'k', meta, async () => Promise.reject(new TypeError('fetch failed'))),
    ).rejects.toThrow('fetch failed')
    let calls = 0
    const write = async () => ++calls
    expect(await runOnce(store, 'k', meta, write)).toEqual({ executed: false, reason: 'blocked' })
    await unblockOperation(store, 'k')
    expect(await runOnce(store, 'k', meta, write)).toEqual({ executed: true, value: 1 })
    expect(calls).toBe(1)
  })

  it.each([408, 500, 502, 503, 504])(
    'r0-1.C1 a %i after the write may have landed is an unknown outcome: key stays started, no replay',
    async status => {
      const db = freshDb()
      const store = integrityStore(db)
      const effects: string[] = []
      await expect(
        runOnce(store, 'k', meta, async () => {
          effects.push('k')
          throw httpError(status)
        }),
      ).rejects.toThrow(`HTTP ${status}`)
      expect(keyStatus(db, 'k')).toBe('started')
      expect(await runOnce(store, 'k', meta, async () => effects.push('k'))).toEqual({
        executed: false,
        reason: 'blocked',
      })
      expect(effects).toEqual(['k'])
    },
  )

  it('r0-1.C2 success marks done and never re-executes', async () => {
    const db = freshDb()
    const store = integrityStore(db)
    let calls = 0
    await runOnce(store, 'k', meta, async () => ++calls)
    expect(keyStatus(db, 'k')).toBe('done')
    expect(await runOnce(store, 'k', meta, async () => ++calls)).toEqual({
      executed: false,
      reason: 'already-done',
    })
    expect(calls).toBe(1)
  })
})
