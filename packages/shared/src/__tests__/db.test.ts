import Database from 'better-sqlite3'
import { describe, it, expect } from 'vitest'
import { openDb, runMigrations } from '../db.js'
import { tableColumns } from '../read.js'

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

  it('adds nullable Slack identity and delivery markers to fresh and existing inputs', () => {
    const legacy = new Database(':memory:')
    legacy.exec(`CREATE TABLE inputs (
      id INTEGER PRIMARY KEY, team_id TEXT, channel_id TEXT, event_id TEXT, thread_ts TEXT, text TEXT
    )`)
    for (const db of [legacy, openDb(':memory:')]) {
      db.exec(`INSERT INTO inputs (team_id, channel_id, event_id, thread_ts, text)
               VALUES ('T', 'C', 'E', '1', 'original')`)
      runMigrations(db)
      runMigrations(db)
      expect(
        db.prepare('SELECT text, message_ts, consumed_at, revoked_at FROM inputs').get(),
      ).toEqual({ text: 'original', message_ts: null, consumed_at: null, revoked_at: null })
      db.close()
    }
  })

  it('upgrades an existing raw_events log twice without losing receipts', () => {
    const legacy = new Database(':memory:')
    legacy.exec(`CREATE TABLE raw_events (
      id INTEGER PRIMARY KEY, team_id TEXT, channel_id TEXT, event_id TEXT, payload TEXT,
      received_at TEXT, UNIQUE (team_id, channel_id, event_id)
    )`)
    legacy.exec(
      "INSERT INTO raw_events (team_id, channel_id, event_id, payload) VALUES ('T', 'C', 'E', '{}')",
    )
    runMigrations(legacy)
    runMigrations(legacy)
    const fresh = openDb(':memory:')
    expect(tableColumns(legacy, 'raw_events').sort()).toEqual(
      tableColumns(fresh, 'raw_events').sort(),
    )
    expect(
      legacy.prepare('SELECT team_id, channel_id, event_id, payload FROM raw_events').all(),
    ).toEqual([{ team_id: 'T', channel_id: 'C', event_id: 'E', payload: '{}' }])
    fresh.close()
    legacy.close()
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

  it('creates the questions and question_answers tables idempotently', () => {
    const db = openDb(':memory:')
    runMigrations(db)
    expect(tableColumns(db, 'questions')).toEqual(
      expect.arrayContaining([
        'id',
        'team_id',
        'channel_id',
        'thread_ts',
        'job_id',
        'action',
        'options',
        'allowed_answerers',
        'expires_at',
        'status',
        'chosen_option',
      ]),
    )
    expect(tableColumns(db, 'question_answers')).toEqual(
      expect.arrayContaining(['question_id', 'actor_id', 'option', 'action_key', 'closing']),
    )
    db.close()
  })
})
