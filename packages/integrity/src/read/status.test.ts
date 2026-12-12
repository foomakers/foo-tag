import { describe, expect, it } from 'vitest'
import { openTestDb } from '@learnn/shared/test-utils'
import { runIntegrityMigrations } from '../save/schema.js'
import { readLastBackupAgeMs, readUncertainOperations } from './status.js'

describe('integrity read helpers', () => {
  it('unavailable on an empty database', () => {
    const db = openTestDb()
    expect(readUncertainOperations(db)).toEqual({ available: false })
    expect(readLastBackupAgeMs(db)).toEqual({ available: false })
  })
  it('counts uncertain operations', () => {
    const db = openTestDb()
    runIntegrityMigrations(db)
    db.exec(
      `INSERT INTO operations (run_id, type, status) VALUES ('r','a','uncertain'),('r','b','verified')`,
    )
    expect(readUncertainOperations(db)).toEqual({ available: true, value: 1 })
  })
  it('backup age from the newest record; null when none', () => {
    const db = openTestDb()
    db.exec('CREATE TABLE backups (created_at TEXT NOT NULL)')
    const now = new Date('2026-01-01T01:00:00Z')
    expect(readLastBackupAgeMs(db, now)).toEqual({ available: true, value: null })
    db.exec(`INSERT INTO backups VALUES ('2026-01-01 00:00:00'), ('2026-01-01 00:30:00')`)
    expect(readLastBackupAgeMs(db, now)).toEqual({ available: true, value: 30 * 60000 })
  })
})
