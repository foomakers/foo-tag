import { describe, expect, it } from 'vitest'
import type {
  EgressDenial,
  ExecutionStore,
  ProxyCallMetadata,
  RunCheckpoint,
  StorageFactory,
} from './index.js'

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

const denial = (reason: EgressDenial['reason'], port: number): EgressDenial => ({
  run: 'run-j',
  host: 'example.com',
  port,
  reason,
  timestamp: port,
})

const checkpoint = (over: Partial<RunCheckpoint> = {}): RunCheckpoint => ({
  conversation: 'C1:1.1',
  runId: 'run-1',
  sessionId: 'sess-1',
  cursor: 'c1',
  progressTs: '2.2',
  startedAt: 1000,
  continuation: 1,
  answeredToolIds: ['t1'],
  posted: false,
  ...over,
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

    it('egress denials keep every concurrent append, in append order, typed fields only', async () => {
      const { egressDenials } = await fresh(factory)
      expect(await egressDenials.rows()).toEqual([])
      const denials: EgressDenial[] = [
        denial('network-none', 443),
        denial('domain-not-allowed', 80),
        denial('port-not-allowed', 22),
        denial('address-not-public', 443),
      ]
      const extra = { path: '/private', body: 'private' }
      await Promise.all(denials.map(d => egressDenials.append({ ...d, ...extra })))
      expect(await egressDenials.rows()).toStrictEqual(denials)
    })
    describeCheckpoints(factory)
  })
}

function describeCheckpoints(factory: StorageFactory): void {
  describe('run checkpoints', () => {
    it('round-trips, overwrites and deletes idempotently', async () => {
      const { runCheckpoints } = await fresh(factory)
      expect(await runCheckpoints.get('C1:1.1', 'run-1')).toBeUndefined()
      await runCheckpoints.put(checkpoint())
      expect(await runCheckpoints.get('C1:1.1', 'run-1')).toEqual(checkpoint())
      const next = checkpoint({ cursor: 'c2', continuation: 2, answeredToolIds: ['t1', 't2'] })
      await runCheckpoints.put(next)
      expect(await runCheckpoints.get('C1:1.1', 'run-1')).toEqual(next)
      await runCheckpoints.delete('C1:1.1', 'run-1')
      await runCheckpoints.delete('C1:1.1', 'run-1')
      expect(await runCheckpoints.get('C1:1.1', 'run-1')).toBeUndefined()
    })

    it('keeps conversations and runs apart; optional fields stay absent', async () => {
      const { runCheckpoints } = await fresh(factory)
      const rest: RunCheckpoint = {
        conversation: 'C2:9.9',
        runId: 'run-1',
        sessionId: 'sess-1',
        startedAt: 1,
        continuation: 0,
        answeredToolIds: [],
        posted: false,
      }
      await runCheckpoints.put(rest)
      await runCheckpoints.put(checkpoint())
      expect(await runCheckpoints.get('C2:9.9', 'run-1')).toEqual(rest)
      expect(await runCheckpoints.get('C1:1.1', 'run-2')).toBeUndefined()
    })

    it('lists the checkpoints of one conversation only', async () => {
      const { runCheckpoints } = await fresh(factory)
      await runCheckpoints.put(checkpoint())
      await runCheckpoints.put(checkpoint({ runId: 'run-2' }))
      await runCheckpoints.put(checkpoint({ conversation: 'C1:1.10' }))
      const runs = (await runCheckpoints.forConversation('C1:1.1')).map(c => c.runId).sort()
      expect(runs).toEqual(['run-1', 'run-2'])
      expect(await runCheckpoints.forConversation('C9:9.9')).toEqual([])
    })
  })
}
