import { describe, expect, it } from 'vitest'
import { describeConfigContract, describeMarketplaceContract } from './contract-config.js'
import { describeCollaborationContract } from './contract-collaboration.js'
import { describeConnectorsContract } from './contract-connectors.js'
import { describeDashboardContract } from './contract-dashboard.js'
import { describeExecutionContract } from './contract-execution.js'
import { describeIntegrityContract } from './contract-integrity.js'
import { describeSessionContract } from './contract-session.js'
import { describeSlackContract } from './contract-slack.js'
import { describeTelegramContract } from './contract-telegram.js'
import type { StorageFactory } from './index.js'

export {
  describeCollaborationContract,
  describeConfigContract,
  describeConnectorsContract,
  describeDashboardContract,
  describeExecutionContract,
  describeIntegrityContract,
  describeSessionContract,
  describeSlackContract,
  describeTelegramContract,
}

/**
 * Port contract suite. Any adapter reuses it unchanged: pass a factory that
 * returns a fresh, empty adapter. Suites assert outcomes, never SQL.
 * Exposed through the `@learnn/shared/storage/contract` subpath so core
 * production code never pulls `vitest`.
 */
export function describeStorageContract(factory: StorageFactory): void {
  describe('storage contract', () => {
    it('hands out a fresh handle each time and closes idempotently', async () => {
      const a = await factory()
      const b = await factory()
      expect(a).not.toBe(b)
      await a.close()
      await a.close()
      await b.close()
    })
  })
  describeIntegrityContract(factory)
  describeSessionContract(factory)
  describeCollaborationContract(factory)
  describeExecutionContract(factory)
  describeConnectorsContract(factory)
  describeSlackContract(factory)
  describeTelegramContract(factory)
  describeConfigContract(factory)
  describeMarketplaceContract(factory)
  describeDashboardContract(factory)
}
