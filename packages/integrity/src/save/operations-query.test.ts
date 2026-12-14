import { describe, it, expect } from 'vitest'
import { openTestDb } from '@learnn/shared/test-utils'
import { runIntegrityMigrations } from './schema.js'
import { operationsForRun, recordOperation } from './operations.js'
import { runOnce } from './once.js'

function freshDb() {
  const db = openTestDb()
  runIntegrityMigrations(db)
  return db
}

describe('operationsForRun (per-run write classification)', () => {
  it('no rows: no external write', () => {
    expect(operationsForRun(freshDb(), 'r1')).toEqual({
      rows: [],
      hasExternalWrite: false,
      uncertain: false,
    })
  })

  it('verified-only: external write, not uncertain', () => {
    const db = freshDb()
    recordOperation(db, { runId: 'r1', type: 'save', status: 'verified' })
    recordOperation(db, { runId: 'r2', type: 'save', status: 'verified' })
    const result = operationsForRun(db, 'r1')
    expect(result.rows).toHaveLength(1)
    expect(result).toMatchObject({ hasExternalWrite: true, uncertain: false })
  })

  it('failed-only: definite failure is not a write', () => {
    const db = freshDb()
    recordOperation(db, { runId: 'r1', type: 'save', status: 'failed' })
    expect(operationsForRun(db, 'r1')).toMatchObject({ hasExternalWrite: false, uncertain: false })
  })

  it('uncertain row counts as possibly-written', () => {
    const db = freshDb()
    recordOperation(db, { runId: 'r1', type: 'save', status: 'uncertain' })
    expect(operationsForRun(db, 'r1')).toMatchObject({ hasExternalWrite: true, uncertain: true })
  })

  it('a key left started (crash mid-write) is surfaced as an uncertain row', async () => {
    const db = freshDb()
    await expect(
      runOnce(db, 'k1', { runId: 'r1', type: 'write' }, async () => {
        throw new TypeError('fetch failed')
      }),
    ).rejects.toThrow()
    const result = operationsForRun(db, 'r1')
    expect(result).toMatchObject({ hasExternalWrite: true, uncertain: true })
    expect(result.rows.some(row => row.status === 'uncertain' && row.detail === 'k1')).toBe(true)
  })

  it('a crash between the done key and the verified row still surfaces the write (N1)', async () => {
    const db = freshDb()
    db.exec(
      `CREATE TRIGGER no_verified BEFORE INSERT ON operations WHEN NEW.status = 'verified'
       BEGIN SELECT RAISE(ABORT, 'crash'); END`,
    )
    await expect(runOnce(db, 'k1', { runId: 'r1', type: 'write' }, async () => 1)).rejects.toThrow(
      'crash',
    )
    expect(operationsForRun(db, 'r1')).toMatchObject({ hasExternalWrite: true, uncertain: true })
  })
})
