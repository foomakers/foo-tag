import {
  describeCollaborationContract,
  describeConfigContract,
  describeIntegrityContract,
  describeSessionContract,
  describeSlackContract,
} from '@learnn/shared/storage/contract'
import type { StorageHandle, StoragePorts } from '@learnn/shared'
import { describe } from 'vitest'
import { createStoragePorts } from './index.js'
import { openTestTable, testEndpoint } from './test-utils.js'

/** A fresh table per test on DynamoDB Local; skips only when the endpoint is unset locally. */
export async function dynamoHandle(): Promise<StorageHandle> {
  const t = await openTestTable()
  return { ports: createStoragePorts(t.table) as StoragePorts, close: () => t.drop() }
}

describe.skipIf(!testEndpoint())('dynamodb contract', () => {
  describeCollaborationContract(dynamoHandle)
  describeConfigContract(dynamoHandle)
  describeIntegrityContract(dynamoHandle)
  describeSessionContract(dynamoHandle)
  describeSlackContract(dynamoHandle)
})
