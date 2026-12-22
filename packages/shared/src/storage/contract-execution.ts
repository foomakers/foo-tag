import { describe, expect, it } from 'vitest'
import type { ExecutionStore, ProxyCallMetadata, StorageFactory } from './index.js'

const fresh = async (factory: StorageFactory): Promise<ExecutionStore> =>
  (await factory()).ports.execution

const call = (n: number): ProxyCallMetadata => ({
  job: 'j',
  run: 'r',
  generation: 1,
  method: 'POST',
  path: '/v1/messages',
  outcome: 'forward',
  bytes: n,
  timestamp: n,
})

/** Execution port contract: append-only audit logs, in order, metadata only. */
export function describeExecutionContract(factory: StorageFactory): void {
  describe('execution ports', () => {
    it('model audit keeps every concurrent append, in append order, metadata only', async () => {
      const { modelAudit } = await fresh(factory)
      await Promise.all(
        [1, 2, 3].map(n => modelAudit.append({ ...call(n), body: 'private' } as ProxyCallMetadata)),
      )
      expect(await modelAudit.rows()).toEqual([call(1), call(2), call(3)])
    })

    it('proxy audit records every outcome, with or without bytes', async () => {
      const { proxyAudit } = await fresh(factory)
      await expect(
        Promise.all([
          proxyAudit.record({ method: 'POST', path: '/a', outcome: 'ok', bytes: 7 }),
          proxyAudit.record({ method: 'GET', path: '/b', outcome: 'rejected-grant' }),
        ]),
      ).resolves.toEqual([undefined, undefined])
    })
  })
}
