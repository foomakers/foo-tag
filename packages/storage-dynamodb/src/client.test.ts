import { StorageError } from '@learnn/shared'
import { describe, expect, it } from 'vitest'
import { configFromEnv, mapError, MAX_ITEM_BYTES, Table } from './client.js'

const named = (name: string, extra: object = {}) => Object.assign(new Error(name), { name }, extra)

describe('mapError', () => {
  it('throttling and conflicts are transient', () => {
    expect(mapError(named('ThrottlingException')).transient).toBe(true)
    expect(mapError(named('ProvisionedThroughputExceededException')).transient).toBe(true)
    expect(
      mapError(
        named('TransactionCanceledException', {
          CancellationReasons: [{ Code: 'TransactionConflict' }],
        }),
      ).transient,
    ).toBe(true)
  })
  it('other failures are permanent StorageErrors', () => {
    const e = mapError(named('ValidationException'))
    expect(e).toBeInstanceOf(StorageError)
    expect(e.transient).toBe(false)
  })
})

describe('size limit', () => {
  it('rejects an item over 400 KB without calling the driver', async () => {
    const table = new Table({ send: () => Promise.reject(new Error('called')) } as never, 't')
    const big = { pk: 'a', sk: 'b', blob: 'x'.repeat(MAX_ITEM_BYTES) }
    await expect(table.put(big)).rejects.toThrow(/exceeds/)
    await expect(table.put(big)).rejects.toBeInstanceOf(StorageError)
  })
})

describe('configFromEnv', () => {
  it('requires the table name', () => {
    expect(() => configFromEnv({})).toThrow(/DYNAMODB_TABLE/)
    expect(configFromEnv({ DYNAMODB_TABLE: 't', DYNAMODB_ENDPOINT: 'http://x' })).toEqual({
      table: 't',
      endpoint: 'http://x',
    })
  })
})
