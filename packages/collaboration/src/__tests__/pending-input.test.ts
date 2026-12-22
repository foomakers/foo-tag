import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it, expect } from 'vitest'
import { openDb, openTestDb, SqlitePendingInputs } from '@learnn/storage-sqlite'

describe('SqlitePendingInputs', () => {
  it('lists a job’s inputs in the order appended', async () => {
    const db = openTestDb()
    const store = new SqlitePendingInputs(db)
    await store.append('J1', 'first')
    await store.append('J1', 'second')
    await store.append('J1', 'third')
    expect(await store.listPending('J1')).toEqual(['first', 'second', 'third'])
    db.close()
  })

  it('scopes the queue per job', async () => {
    const db = openTestDb()
    const store = new SqlitePendingInputs(db)
    await store.append('J1', 'a')
    await store.append('J2', 'b')
    await store.clearPending('J1')
    expect(await store.listPending('J1')).toEqual([])
    expect(await store.listPending('J2')).toEqual(['b'])
    db.close()
  })

  it('clear empties the queue and an empty queue lists nothing', async () => {
    const db = openTestDb()
    const store = new SqlitePendingInputs(db)
    expect(await store.listPending('J1')).toEqual([])
    await store.append('J1', 'a')
    await store.clearPending('J1')
    expect(await store.listPending('J1')).toEqual([])
    db.close()
  })

  it('takePending returns the queue in order and clears it', async () => {
    const db = openTestDb()
    const store = new SqlitePendingInputs(db)
    await store.append('J1', 'a')
    await store.append('J1', 'b')
    expect(await store.takePending('J1')).toEqual(['a', 'b'])
    expect(await store.takePending('J1')).toEqual([])
    db.close()
  })

  it('survives a reopen with order preserved (crash/resume)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'pending-'))
    const path = join(dir, 'q.db')
    const first = openDb(path)
    const store = new SqlitePendingInputs(first)
    await store.append('J1', 'a')
    await store.append('J1', 'b')
    first.close()
    const second = openDb(path)
    expect(await new SqlitePendingInputs(second).listPending('J1')).toEqual(['a', 'b'])
    second.close()
    rmSync(dir, { recursive: true })
  })
})
