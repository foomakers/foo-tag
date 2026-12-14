import { describe, it, expect } from 'vitest'
import { openTestDb } from '@learnn/shared/test-utils'
import { runIntegrityMigrations } from './schema.js'
import { recordOperation } from './operations.js'

describe('recordOperation — denied out-of-grant attempt (SEC-06)', () => {
  it('persists a failed row with the denial detail', () => {
    const db = openTestDb()
    runIntegrityMigrations(db)
    const id = recordOperation(db, {
      runId: 'r1',
      type: 'proxy:linear.deleteIssue',
      status: 'failed',
      detail: 'not-granted',
    })
    expect(
      db.prepare('SELECT run_id, type, status, detail FROM operations WHERE id = ?').get(id),
    ).toEqual({
      run_id: 'r1',
      type: 'proxy:linear.deleteIssue',
      status: 'failed',
      detail: 'not-granted',
    })
  })
})
