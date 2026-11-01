import { describe, it, expect, beforeEach } from 'vitest'
import { OperationsStore, recordedWrite, type Db } from '../operations.js'
import { openOperationsTestDb } from '../test-utils/index.js'

let db: Db
let store: OperationsStore

beforeEach(() => {
  db = openOperationsTestDb()
  store = new OperationsStore(db)
})

const spec = {
  connector: 'github',
  operation: 'updateIssue',
  idempotencyKey: 'github:abc',
  target: 'learnn-com/learnn-tag#29',
}

describe('OperationsStore', () => {
  it('records a pending row before any external call (AC-2)', () => {
    const row = store.record(spec)
    expect(row.state).toBe('pending')
    expect(row.connector).toBe('github')
    expect(row.operation).toBe('updateIssue')
    expect(row.target).toBe('learnn-com/learnn-tag#29')
    expect(store.get(row.id).state).toBe('pending')
  })

  it('is idempotent on the key: a second record returns the same row', () => {
    const first = store.record(spec)
    const second = store.record(spec)
    expect(second.id).toBe(first.id)
  })

  it('transitions succeeded / failed / uncertain', () => {
    const row = store.record(spec)
    expect(store.markSucceeded(row.id).state).toBe('succeeded')
    const row2 = store.record({ ...spec, idempotencyKey: 'k2' })
    expect(store.markFailed(row2.id, 'bad').state).toBe('failed')
    expect(store.get(row2.id).detail).toBe('bad')
    const row3 = store.record({ ...spec, idempotencyKey: 'k3' })
    expect(store.markUncertain(row3.id, 'crash').state).toBe('uncertain')
  })
})

describe('recordedWrite (operations-row-before-write, OP-01)', () => {
  it('records the row BEFORE the write runs and marks it succeeded', async () => {
    let stateAtCall: string | undefined
    const { row, result } = await recordedWrite(store, spec, async () => {
      stateAtCall = store.findByIdempotencyKey(spec.idempotencyKey)?.state
      return { ok: true }
    })
    expect(stateAtCall).toBe('pending') // the row existed before the call
    expect(result.ok).toBe(true)
    expect(row.state).toBe('succeeded')
  })

  it('marks the row failed on a clean not-ok outcome (no effect)', async () => {
    const { row, result } = await recordedWrite(store, spec, async () => ({
      ok: false,
      detail: 'refused',
    }))
    expect(result).toEqual({ ok: false, detail: 'refused' })
    expect(row.state).toBe('failed')
    expect(row.detail).toBe('refused')
  })

  it('marks the row uncertain when the write throws (crash boundary, epic #7)', async () => {
    await expect(
      recordedWrite(store, spec, async () => {
        throw new Error('boom')
      }),
    ).rejects.toThrow('boom')
    expect(store.findByIdempotencyKey(spec.idempotencyKey)?.state).toBe('uncertain')
  })

  it('does not re-run a write whose identity already succeeded (no duplicate)', async () => {
    let calls = 0
    await recordedWrite(store, spec, async () => {
      calls++
      return { ok: true }
    })
    const second = await recordedWrite(store, spec, async () => {
      calls++
      return { ok: true }
    })
    expect(calls).toBe(1)
    expect(second.row.state).toBe('succeeded')
  })

  it('retries a previously failed identity on the same key', async () => {
    let calls = 0
    await recordedWrite(store, spec, async () => {
      calls++
      return { ok: false, detail: 'transient' }
    })
    const retry = await recordedWrite(store, spec, async () => {
      calls++
      return { ok: true }
    })
    expect(calls).toBe(2)
    expect(retry.row.state).toBe('succeeded')
  })
})
