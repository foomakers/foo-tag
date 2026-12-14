import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it, expect } from 'vitest'
import { openDb } from '@learnn/shared'
import { openTestDb } from '@learnn/shared/test-utils'
import { SqlitePendingInputs } from '../pending-input.js'

describe('SqlitePendingInputs', () => {
  it('lists a job’s inputs in the order appended', () => {
    const db = openTestDb()
    const store = new SqlitePendingInputs(db)
    store.append('J1', 'first')
    store.append('J1', 'second')
    store.append('J1', 'third')
    expect(store.listPending('J1')).toEqual(['first', 'second', 'third'])
    db.close()
  })

  it('scopes the queue per job', () => {
    const db = openTestDb()
    const store = new SqlitePendingInputs(db)
    store.append('J1', 'a')
    store.append('J2', 'b')
    store.clearPending('J1')
    expect(store.listPending('J1')).toEqual([])
    expect(store.listPending('J2')).toEqual(['b'])
    db.close()
  })

  it('clear empties the queue and an empty queue lists nothing', () => {
    const db = openTestDb()
    const store = new SqlitePendingInputs(db)
    expect(store.listPending('J1')).toEqual([])
    store.append('J1', 'a')
    store.clearPending('J1')
    expect(store.listPending('J1')).toEqual([])
    db.close()
  })

  it('takePending returns the queue in order and clears it', () => {
    const db = openTestDb()
    const store = new SqlitePendingInputs(db)
    store.append('J1', 'a')
    store.append('J1', 'b')
    expect(store.takePending('J1')).toEqual(['a', 'b'])
    expect(store.takePending('J1')).toEqual([])
    db.close()
  })

  it('survives a reopen with order preserved (crash/resume)', () => {
    const dir = mkdtempSync(join(tmpdir(), 'pending-'))
    const path = join(dir, 'q.db')
    const first = openDb(path)
    const store = new SqlitePendingInputs(first)
    store.append('J1', 'a')
    store.append('J1', 'b')
    first.close()
    const second = openDb(path)
    expect(new SqlitePendingInputs(second).listPending('J1')).toEqual(['a', 'b'])
    second.close()
    rmSync(dir, { recursive: true })
  })
})
