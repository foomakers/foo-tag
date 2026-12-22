import { describe, expect, it } from 'vitest'
import {
  readLastBackupAgeMs,
  readUncertainOperationList,
  readUncertainOperations,
} from './status.js'
import { openTestDb, integrityStore, runIntegrityMigrations } from '@learnn/storage-sqlite'

describe('integrity read helpers', () => {
  it('unavailable on an empty database', async () => {
    const db = openTestDb()
    const store = integrityStore(db)
    expect(await readUncertainOperations(store)).toEqual({ available: false })
    expect(await readLastBackupAgeMs(store)).toEqual({ available: false })
  })
  it('counts uncertain operations', async () => {
    const db = openTestDb()
    const store = integrityStore(db)
    runIntegrityMigrations(db)
    db.exec(
      `INSERT INTO operations (run_id, type, status) VALUES ('r','a','uncertain'),('r','b','verified')`,
    )
    expect(await readUncertainOperations(store)).toEqual({ available: true, value: 1 })
  })
  it('backup age from the newest record; null when none', async () => {
    const db = openTestDb()
    const store = integrityStore(db)
    db.exec('CREATE TABLE backups (created_at TEXT NOT NULL)')
    const now = new Date('2026-01-01T01:00:00Z')
    expect(await readLastBackupAgeMs(store, now)).toEqual({ available: true, value: null })
    db.exec(`INSERT INTO backups VALUES ('2026-01-01 00:00:00'), ('2026-01-01 00:30:00')`)
    expect(await readLastBackupAgeMs(store, now)).toEqual({ available: true, value: 30 * 60000 })
  })

  it('lists uncertain operations oldest first with key presence', async () => {
    const db = openTestDb()
    const store = integrityStore(db)
    expect(await readUncertainOperationList(store)).toEqual({ available: false })
    runIntegrityMigrations(db)
    expect(await readUncertainOperationList(store)).toEqual({ available: true, value: [] })
    db.exec(
      `INSERT INTO operations (run_id, type, status, idempotency_key) VALUES ('r','a','uncertain','k'),('r','b','verified',NULL),('r','c','uncertain',NULL)`,
    )
    expect(await readUncertainOperationList(store)).toEqual({
      available: true,
      value: [
        { id: 1, type: 'a', keyed: true },
        { id: 3, type: 'c', keyed: false },
      ],
    })
  })
})
