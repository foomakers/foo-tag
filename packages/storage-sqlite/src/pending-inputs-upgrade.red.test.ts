import Database from 'better-sqlite3'
import { describe, it, expect } from 'vitest'
import { runMigrations } from './open.js'

// r2-g1 / r1-5: a database created before channel_id/message_ts existed must gain them on open.
const PRE_PR_TABLE = `CREATE TABLE pending_inputs (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  job_id TEXT NOT NULL,
  text TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
)`
const INSERT =
  'INSERT INTO pending_inputs (job_id, text, channel_id, message_ts) VALUES (?, ?, ?, ?)'
const EDIT = 'UPDATE pending_inputs SET text = ? WHERE channel_id = ? AND message_ts = ?'

const legacyDb = (): Database.Database => {
  const db = new Database(':memory:')
  db.exec(PRE_PR_TABLE)
  db.prepare('INSERT INTO pending_inputs (job_id, text) VALUES (?, ?)').run('J0', 'old')
  return db
}

const columns = (db: Database.Database): string[] =>
  (db.prepare('PRAGMA table_info(pending_inputs)').all() as { name: string }[]).map(c => c.name)

describe('pending_inputs upgrade from the pre-PR schema (r1-5)', () => {
  it('r2-g1-w1: runMigrations on a pre-PR table adds channel_id and message_ts', () => {
    const db = legacyDb()
    runMigrations(db)
    expect(columns(db)).toEqual(expect.arrayContaining(['channel_id', 'message_ts']))
  })

  it('r2-g1-w2: after upgrade, append with an origin succeeds and edit replaces it', () => {
    const db = legacyDb()
    runMigrations(db)
    expect(() => db.prepare(INSERT).run('J1', 'hello', 'C1', '1.0')).not.toThrow()
    expect(db.prepare(EDIT).run('x', 'C1', '1.0').changes).toBe(1)
  })

  it('r2-g1-w3: the pre-existing queued row survives the upgrade, FIFO kept', () => {
    const db = legacyDb()
    runMigrations(db)
    db.prepare(INSERT).run('J0', 'new', 'C1', '2.0')
    const rows = db.prepare('SELECT text FROM pending_inputs ORDER BY seq').all()
    expect(rows).toEqual([{ text: 'old' }, { text: 'new' }])
  })
})
