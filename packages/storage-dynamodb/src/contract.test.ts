import { describeStorageContract } from '@learnn/shared/storage/contract'
import type { StorageHandle } from '@learnn/shared'
import { describe, expect, it, onTestFinished } from 'vitest'
import { DynamoInputStore, inputSk } from './collab-inputs.js'
import { createStoragePorts } from './index.js'
import { P } from './keys.js'
import { openTestTable, testEndpoint } from './test-utils.js'

/** A fresh table per test on DynamoDB Local; skips only when the endpoint is unset locally. */
export async function dynamoHandle(): Promise<StorageHandle> {
  const t = await openTestTable()
  return { ports: createStoragePorts(t.table), close: () => t.drop() }
}

describe.skipIf(!testEndpoint())('dynamodb contract', () => {
  describeStorageContract(dynamoHandle)

  it('backfills legacy history idempotently and reads the canonical revision', async () => {
    const { table, drop } = await openTestTable()
    onTestFinished(drop)
    const store = new DynamoInputStore(table)
    const thread = { teamId: 'T1', channelId: 'C1', threadTs: '9.0' }
    const legacy = { ...thread, eventId: 'legacy', authorId: 'U1', eventTs: '9.2' }
    const row = {
      ...legacy,
      pk: P.inputs,
      sk: inputSk(legacy),
      id: 1,
      text: 'old text',
      state: 'completed',
    }
    await table.put(row)
    await store.backfillHistory()
    await table.put({ ...row, text: 'current text' })
    await store.backfillHistory()

    const history = {
      ...thread,
      before: { eventTs: '10.0', eventId: 'current', inputId: 2 },
      pageSize: 1,
    }
    expect(await Array.fromAsync(store.readDeliveredHistory(history))).toEqual([
      { ...legacy, text: 'current text' },
    ])
    await table.put({ ...row, revokedAt: '2026-01-01' })
    expect(await Array.fromAsync(store.readDeliveredHistory(history))).toEqual([])
  })

  it('lets DynamoDB TTL collect expired console sessions (epoch seconds)', async () => {
    const { table, drop } = await openTestTable()
    onTestFinished(drop)
    await createStoragePorts(table).collaboration.consoleIdentity.createSession({
      tokenHash: 'h',
      userId: 'u',
      expiresAt: 1_700_000_000_500,
    })
    expect((await table.get(P.consoleSessions, 'h'))?.['ttl']).toBe(1_700_000_001)
  })
})
