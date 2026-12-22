import { describe, it, expect } from 'vitest'
import {
  getOperation,
  markInFlight,
  reconcileOperation,
  recordPlanned,
  settle,
  type Reconciler,
} from '../index.js'
import { openTestDb, integrityStore, runIntegrityMigrations } from '@learnn/storage-sqlite'

async function uncertainOp() {
  const db = openTestDb()
  const store = integrityStore(db)
  runIntegrityMigrations(db)
  const id = await recordPlanned(store, {
    runId: 'r',
    type: 'github.issue.create',
    idempotencyKey: 'k',
  })
  await markInFlight(store, id)
  await settle(store, id, 'uncertain')
  return { db, store, id }
}

describe('reconcileOperation', () => {
  it('hands the reconciler the operation plannedAt', async () => {
    const { store, id } = await uncertainOp()
    let plannedAt: string | undefined
    await reconcileOperation(store, id, async r => {
      plannedAt = r.plannedAt
      return { outcome: 'unresolved' }
    })
    expect(plannedAt).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/)
  })

  it('found → succeeded with the external ref', async () => {
    const { store, id } = await uncertainOp()
    const r: Reconciler = async () => ({ outcome: 'succeeded', externalRef: 'ref1' })
    expect(await reconcileOperation(store, id, r)).toBe('succeeded')
    expect(await getOperation(store, id)).toMatchObject({ state: 'succeeded', externalRef: 'ref1' })
  })

  it('absent → failed', async () => {
    const { store, id } = await uncertainOp()
    expect(await reconcileOperation(store, id, async () => ({ outcome: 'failed' }))).toBe('failed')
    expect((await getOperation(store, id))?.state).toBe('failed')
  })

  it('unresolved or throwing reconciler → stays uncertain', async () => {
    const { store, id } = await uncertainOp()
    expect(await reconcileOperation(store, id, async () => ({ outcome: 'unresolved' }))).toBe(
      'uncertain',
    )
    expect(
      await reconcileOperation(store, id, async () => {
        throw new Error('down')
      }),
    ).toBe('uncertain')
    expect((await getOperation(store, id))?.state).toBe('uncertain')
  })

  it('passes op, input and the stored idempotency key; never re-executes', async () => {
    const { store, id } = await uncertainOp()
    const seen: unknown[] = []
    await reconcileOperation(store, id, async req => (seen.push(req), { outcome: 'unresolved' }))
    expect(seen).toEqual([
      {
        op: 'github.issue.create',
        input: {},
        idempotencyKey: 'k',
        plannedAt: expect.any(String),
      },
    ])
  })

  it('second pass is stable and does not call the connector again', async () => {
    const { store, id } = await uncertainOp()
    let calls = 0
    const r: Reconciler = async () => (calls++, { outcome: 'succeeded', externalRef: 'x' })
    await reconcileOperation(store, id, r)
    expect(await reconcileOperation(store, id, r)).toBe('succeeded')
    expect(calls).toBe(1)
  })

  it('ignores operations that are not uncertain', async () => {
    const db = openTestDb()
    const store = integrityStore(db)
    runIntegrityMigrations(db)
    const id = await recordPlanned(store, { runId: 'r', type: 't' })
    expect(await reconcileOperation(store, id, async () => ({ outcome: 'failed' }))).toBe('planned')
  })

  it('unknown id throws', async () => {
    const db = openTestDb()
    const store = integrityStore(db)
    runIntegrityMigrations(db)
    await expect(reconcileOperation(store, 9, async () => ({ outcome: 'failed' }))).rejects.toThrow(
      /not found/,
    )
  })
})
