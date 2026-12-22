import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { assertTable } from './index.js'
import { openTestTable, testEndpoint, type TestTable } from './test-utils.js'

describe.skipIf(!testEndpoint())('table smoke (DynamoDB Local)', () => {
  let t: TestTable
  beforeAll(async () => {
    t = await openTestTable()
  })
  afterAll(async () => t.drop())

  it('conditional put refuses the second writer and writes nothing', async () => {
    const item = { pk: 'X', sk: '1', v: 1 }
    expect(await t.table.put(item, 'attribute_not_exists(pk)')).toBe(true)
    expect(await t.table.put({ ...item, v: 2 }, 'attribute_not_exists(pk)')).toBe(false)
    expect((await t.table.get('X', '1'))?.['v']).toBe(1)
  })
  it('seq counter is monotonic', async () => {
    const a = await t.table.nextSeq('q')
    const b = await t.table.nextSeq('q')
    expect(b).toBeGreaterThan(a)
  })
  it('transaction is all-or-nothing', async () => {
    const ok = await t.table.transact([
      { put: { pk: 'T', sk: '1' } },
      { put: { pk: 'X', sk: '1' }, cond: 'attribute_not_exists(pk)' },
    ])
    expect(ok).toBe(false)
    expect(await t.table.get('T', '1')).toBeUndefined()
  })
  it('missing table fails fast naming it', async () => {
    await expect(assertTable({ ...t.config, table: 'nope-table' })).rejects.toThrow(/nope-table/)
  })
})
