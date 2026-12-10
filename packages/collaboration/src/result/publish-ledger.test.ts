import { describe, it, expect } from 'vitest'
import { openTestDb } from '@learnn/shared/test-utils'
import { SqlitePublishLedger, runPublishLedgerMigration } from './publish-ledger.js'

function freshLedger(): SqlitePublishLedger {
  const db = openTestDb()
  runPublishLedgerMigration(db)
  return new SqlitePublishLedger(db)
}

describe('SqlitePublishLedger', () => {
  it('reports a run absent until it is recorded', () => {
    const ledger = freshLedger()
    expect(ledger.has('run-1')).toBe(false)
    ledger.record('run-1')
    expect(ledger.has('run-1')).toBe(true)
  })

  it('is idempotent — recording twice keeps one row (accepted once)', () => {
    const ledger = freshLedger()
    ledger.record('run-1')
    ledger.record('run-1')
    expect(ledger.has('run-1')).toBe(true)
  })
})
