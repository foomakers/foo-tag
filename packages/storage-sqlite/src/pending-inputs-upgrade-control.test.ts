import Database from 'better-sqlite3'
import { describe, it, expect } from 'vitest'
import { openDb, runMigrations } from './open.js'

// r2-g1 / r1-5: a database created before channel_id/message_ts existed must gain them on open.
const PRE_PR_TABLE = `CREATE TABLE pending_inputs (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  job_id TEXT NOT NULL,
  text TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
)`

const legacyDb = (): Database.Database => {
  const db = new Database(':memory:')
  db.exec(PRE_PR_TABLE)
  db.prepare('INSERT INTO pending_inputs (job_id, text) VALUES (?, ?)').run('J0', 'old')
  return db
}

const columns = (db: Database.Database): string[] =>
  (db.prepare('PRAGMA table_info(pending_inputs)').all() as { name: string }[]).map(c => c.name)

describe('pending_inputs upgrade controls (r1-5)', () => {
  it('r2-g1-c1: control — upgrade is idempotent (second run does not throw)', () => {
    const db = legacyDb()
    runMigrations(db)
    expect(() => runMigrations(db)).not.toThrow()
  })

  it('r2-g1-c2: control — a fresh database has both columns', () => {
    expect(columns(openDb(':memory:'))).toEqual(
      expect.arrayContaining(['channel_id', 'message_ts']),
    )
  })
})
