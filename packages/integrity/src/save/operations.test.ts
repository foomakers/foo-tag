import { describe, it, expect } from 'vitest'
import {
  appendAudit,
  getOperation,
  listAudit,
  markInFlight,
  recordOperation,
  recordPlanned,
  settle,
  transitionOperation,
} from '../index.js'
import { openTestDb, integrityStore, runIntegrityMigrations } from '@learnn/storage-sqlite'

function freshDb() {
  const db = openTestDb()
  runIntegrityMigrations(db)
  return db
}
const planned = { runId: 'r1', type: 'github.createIssue', input: { title: 't' } }

describe('operation lifecycle', () => {
  it('records planned with idempotency key and input', async () => {
    const db = freshDb()
    const store = integrityStore(db)
    const id = await recordPlanned(store, { ...planned, idempotencyKey: 'k1' })
    expect(await getOperation(store, id)).toMatchObject({
      id,
      state: 'planned',
      idempotencyKey: 'k1',
      input: { title: 't' },
      externalRef: null,
    })
  })

  it('idempotency key is optional', async () => {
    const db = freshDb()
    const store = integrityStore(db)
    const id = await recordPlanned(store, planned)
    expect((await getOperation(store, id))?.idempotencyKey).toBeNull()
  })

  it.each(['succeeded', 'uncertain', 'failed'] as const)(
    'planned → in_flight → %s',
    async state => {
      const db = freshDb()
      const store = integrityStore(db)
      const id = await recordPlanned(store, planned)
      await markInFlight(store, id)
      expect((await getOperation(store, id))?.state).toBe('in_flight')
      await settle(store, id, state, {
        detail: 'd',
        externalRef: state === 'succeeded' ? 'ref' : undefined,
      })
      expect(await getOperation(store, id)).toMatchObject({
        state,
        detail: 'd',
        externalRef: state === 'succeeded' ? 'ref' : null,
      })
    },
  )

  it('rejects illegal transitions', async () => {
    const db = freshDb()
    const store = integrityStore(db)
    const id = await recordPlanned(store, planned)
    await expect(settle(store, id, 'succeeded')).rejects.toThrow(
      /illegal transition planned → succeeded/,
    )
    await markInFlight(store, id)
    await settle(store, id, 'succeeded')
    await expect(markInFlight(store, id)).rejects.toThrow(
      /illegal transition succeeded → in_flight/,
    )
    await expect(settle(store, id, 'failed')).rejects.toThrow(/illegal transition/)
  })

  it('allows uncertain/failed → in_flight (retry) and uncertain → succeeded/failed (reconcile)', async () => {
    const db = freshDb()
    const store = integrityStore(db)
    const a = await recordPlanned(store, planned)
    await markInFlight(store, a)
    await settle(store, a, 'uncertain')
    await settle(store, a, 'failed')
    await markInFlight(store, a)
    expect((await getOperation(store, a))?.state).toBe('in_flight')
    const b = await recordPlanned(store, planned)
    await markInFlight(store, b)
    await settle(store, b, 'uncertain')
    await settle(store, b, 'succeeded', { externalRef: 'x' })
    expect((await getOperation(store, b))?.externalRef).toBe('x')
  })

  it('transitionOperation guards on the expected current state (concurrent resolution)', async () => {
    const db = freshDb()
    const store = integrityStore(db)
    const id = await recordPlanned(store, planned)
    await markInFlight(store, id)
    await settle(store, id, 'uncertain')
    expect(
      await transitionOperation(
        store,
        id,
        { from: 'uncertain', to: 'succeeded' },
        { externalRef: 'r' },
      ),
    ).toBe(true)
    expect(
      await transitionOperation(
        store,
        id,
        { from: 'uncertain', to: 'succeeded' },
        { externalRef: 'r2' },
      ),
    ).toBe(false)
    expect((await getOperation(store, id))?.externalRef).toBe('r')
  })

  it('unknown id: getOperation undefined, transition throws', async () => {
    const db = freshDb()
    const store = integrityStore(db)
    expect(await getOperation(store, 99)).toBeUndefined()
    await expect(markInFlight(store, 99)).rejects.toThrow(/not found/)
  })

  it('migration is idempotent and upgrades a legacy operations table', async () => {
    const db = openTestDb()
    const store = integrityStore(db)
    db.exec(
      `CREATE TABLE operations (id INTEGER PRIMARY KEY AUTOINCREMENT, run_id TEXT NOT NULL, type TEXT NOT NULL, status TEXT NOT NULL, detail TEXT, created_at TEXT NOT NULL DEFAULT (datetime('now')))`,
    )
    runIntegrityMigrations(db)
    runIntegrityMigrations(db)
    const id = await recordPlanned(store, { ...planned, idempotencyKey: 'k' })
    expect((await getOperation(store, id))?.idempotencyKey).toBe('k')
  })

  it('legacy recordOperation still writes terminal rows', async () => {
    const db = freshDb()
    const store = integrityStore(db)
    const id = await recordOperation(store, { runId: 'r', type: 't', status: 'verified' })
    expect((await getOperation(store, id))?.state).toBe('verified')
  })

  it('audit records are appended and listed per operation', async () => {
    const db = freshDb()
    const store = integrityStore(db)
    const id = await recordPlanned(store, planned)
    await appendAudit(store, { operationId: id, actor: 'U1', action: 'link', detail: 'ref' })
    expect(await listAudit(store, id)).toEqual([
      expect.objectContaining({ operationId: id, actor: 'U1', action: 'link', detail: 'ref' }),
    ])
  })
})

describe('recordOperation — denied out-of-grant attempt (SEC-06)', () => {
  it('persists a failed row with the denial detail', async () => {
    const db = openTestDb()
    const store = integrityStore(db)
    runIntegrityMigrations(db)
    const id = await recordOperation(store, {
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
