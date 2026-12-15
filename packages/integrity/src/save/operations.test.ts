import { describe, it, expect } from 'vitest'
import { openTestDb } from '@learnn/shared/test-utils'
import {
  appendAudit,
  getOperation,
  listAudit,
  markInFlight,
  recordOperation,
  recordPlanned,
  runIntegrityMigrations,
  settle,
  transitionOperation,
} from '../index.js'

function freshDb() {
  const db = openTestDb()
  runIntegrityMigrations(db)
  return db
}
const planned = { runId: 'r1', type: 'github.createIssue', input: { title: 't' } }

describe('operation lifecycle', () => {
  it('records planned with idempotency key and input', () => {
    const db = freshDb()
    const id = recordPlanned(db, { ...planned, idempotencyKey: 'k1' })
    expect(getOperation(db, id)).toMatchObject({
      id,
      state: 'planned',
      idempotencyKey: 'k1',
      input: { title: 't' },
      externalRef: null,
    })
  })

  it('idempotency key is optional', () => {
    const db = freshDb()
    const id = recordPlanned(db, planned)
    expect(getOperation(db, id)?.idempotencyKey).toBeNull()
  })

  it.each(['succeeded', 'uncertain', 'failed'] as const)('planned → in_flight → %s', state => {
    const db = freshDb()
    const id = recordPlanned(db, planned)
    markInFlight(db, id)
    expect(getOperation(db, id)?.state).toBe('in_flight')
    settle(db, id, state, { detail: 'd', externalRef: state === 'succeeded' ? 'ref' : undefined })
    expect(getOperation(db, id)).toMatchObject({
      state,
      detail: 'd',
      externalRef: state === 'succeeded' ? 'ref' : null,
    })
  })

  it('rejects illegal transitions', () => {
    const db = freshDb()
    const id = recordPlanned(db, planned)
    expect(() => settle(db, id, 'succeeded')).toThrow(/illegal transition planned → succeeded/)
    markInFlight(db, id)
    settle(db, id, 'succeeded')
    expect(() => markInFlight(db, id)).toThrow(/illegal transition succeeded → in_flight/)
    expect(() => settle(db, id, 'failed')).toThrow(/illegal transition/)
  })

  it('allows uncertain/failed → in_flight (retry) and uncertain → succeeded/failed (reconcile)', () => {
    const db = freshDb()
    const a = recordPlanned(db, planned)
    markInFlight(db, a)
    settle(db, a, 'uncertain')
    settle(db, a, 'failed')
    markInFlight(db, a)
    expect(getOperation(db, a)?.state).toBe('in_flight')
    const b = recordPlanned(db, planned)
    markInFlight(db, b)
    settle(db, b, 'uncertain')
    settle(db, b, 'succeeded', { externalRef: 'x' })
    expect(getOperation(db, b)?.externalRef).toBe('x')
  })

  it('transitionOperation guards on the expected current state (concurrent resolution)', () => {
    const db = freshDb()
    const id = recordPlanned(db, planned)
    markInFlight(db, id)
    settle(db, id, 'uncertain')
    expect(
      transitionOperation(db, id, { from: 'uncertain', to: 'succeeded' }, { externalRef: 'r' }),
    ).toBe(true)
    expect(
      transitionOperation(db, id, { from: 'uncertain', to: 'succeeded' }, { externalRef: 'r2' }),
    ).toBe(false)
    expect(getOperation(db, id)?.externalRef).toBe('r')
  })

  it('unknown id: getOperation undefined, transition throws', () => {
    const db = freshDb()
    expect(getOperation(db, 99)).toBeUndefined()
    expect(() => markInFlight(db, 99)).toThrow(/not found/)
  })

  it('migration is idempotent and upgrades a legacy operations table', () => {
    const db = openTestDb()
    db.exec(
      `CREATE TABLE operations (id INTEGER PRIMARY KEY AUTOINCREMENT, run_id TEXT NOT NULL, type TEXT NOT NULL, status TEXT NOT NULL, detail TEXT, created_at TEXT NOT NULL DEFAULT (datetime('now')))`,
    )
    runIntegrityMigrations(db)
    runIntegrityMigrations(db)
    const id = recordPlanned(db, { ...planned, idempotencyKey: 'k' })
    expect(getOperation(db, id)?.idempotencyKey).toBe('k')
  })

  it('legacy recordOperation still writes terminal rows', () => {
    const db = freshDb()
    const id = recordOperation(db, { runId: 'r', type: 't', status: 'verified' })
    expect(getOperation(db, id)?.state).toBe('verified')
  })

  it('audit records are appended and listed per operation', () => {
    const db = freshDb()
    const id = recordPlanned(db, planned)
    appendAudit(db, { operationId: id, actor: 'U1', action: 'link', detail: 'ref' })
    expect(listAudit(db, id)).toEqual([
      expect.objectContaining({ operationId: id, actor: 'U1', action: 'link', detail: 'ref' }),
    ])
  })
})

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
