import { describe, it, expect } from 'vitest'
import { openDb, runMigrations } from '../db.js'

describe('openDb + migrations', () => {
  it('creates the raw_events and inputs tables on an in-memory database', () => {
    const db = openDb(':memory:')
    const tables = db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
      .all()
      .map(r => (r as { name: string }).name)
    expect(tables).toContain('raw_events')
    expect(tables).toContain('inputs')
    expect(tables).toContain('pending_inputs')
    expect(tables).toContain('queued_jobs')
    db.close()
  })

  it('is idempotent when applied twice', () => {
    const db = openDb(':memory:')
    expect(() => runMigrations(db)).not.toThrow()
    db.close()
  })

  it('enforces the idempotency key on raw_events', () => {
    const db = openDb(':memory:')
    const insert = db.prepare(
      'INSERT OR IGNORE INTO raw_events (team_id, channel_id, event_id, payload) VALUES (?, ?, ?, ?)',
    )
    const first = insert.run('T', 'C', 'E', '{}')
    const second = insert.run('T', 'C', 'E', '{}')
    expect(first.changes).toBe(1)
    expect(second.changes).toBe(0)
    db.close()
  })
})
