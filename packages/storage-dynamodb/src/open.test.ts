import { describe, expect, it } from 'vitest'
import { openDynamoPorts } from './index.js'
import { openTestTable, testEndpoint } from './test-utils.js'

describe('openDynamoPorts', () => {
  it('requires DYNAMODB_TABLE', async () => {
    await expect(openDynamoPorts({})).rejects.toThrow('DYNAMODB_TABLE')
  })

  describe.skipIf(!testEndpoint())('against DynamoDB Local', () => {
    const endpoint = testEndpoint()
    it('names a missing table', async () => {
      const env = { DYNAMODB_TABLE: 'no-such-table', DYNAMODB_ENDPOINT: endpoint }
      await expect(openDynamoPorts(env)).rejects.toThrow('"no-such-table" does not exist')
    })

    it('composes every port over an existing table', async () => {
      const t = await openTestTable()
      try {
        const ports = await openDynamoPorts({
          DYNAMODB_TABLE: t.table.name,
          DYNAMODB_ENDPOINT: endpoint,
        })
        expect(Object.keys(ports).sort()).toEqual([
          'collaboration',
          'config',
          'connectors',
          'execution',
          'integrity',
          'session',
          'slack',
          'telegram',
        ])
      } finally {
        await t.drop()
      }
    })
  })
})
