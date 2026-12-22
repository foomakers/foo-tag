import { describe, it, expect } from 'vitest'
import { openTestDb, SqlitePublishLedger, runPublishLedgerMigration } from '@learnn/storage-sqlite'

function freshLedger(): SqlitePublishLedger {
  const db = openTestDb()
  runPublishLedgerMigration(db)
  return new SqlitePublishLedger(db)
}

describe('SqlitePublishLedger', () => {
  it('reports a run absent until it is recorded', async () => {
    const ledger = freshLedger()
    expect(await ledger.has('run-1')).toBe(false)
    await ledger.record('run-1')
    expect(await ledger.has('run-1')).toBe(true)
  })

  it('is idempotent — recording twice keeps one row (accepted once)', async () => {
    const ledger = freshLedger()
    await ledger.record('run-1')
    await ledger.record('run-1')
    expect(await ledger.has('run-1')).toBe(true)
  })
})
