import { describeStorageContract } from '@learnn/shared/storage/contract'
import type { StorageHandle } from '@learnn/shared'
import { describe } from 'vitest'
import { createStoragePorts } from './index.js'
import { openTestTable, testEndpoint } from './test-utils.js'

/** A fresh table per test on DynamoDB Local; skips only when the endpoint is unset locally. */
export async function dynamoHandle(): Promise<StorageHandle> {
  const t = await openTestTable()
  return { ports: createStoragePorts(t.table), close: () => t.drop() }
}

describe.skipIf(!testEndpoint())('dynamodb contract', () => {
  describeStorageContract(dynamoHandle)
})
