import { describe, expect, it } from 'vitest'
import type {
  EgressDenial,
  ExecutionStore,
  ProxyCallMetadata,
  RunCheckpoint,
  StorageFactory,
  ThreadSandbox,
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
    describeThreadSandboxes(factory)
    describePatches(factory)
  })
}

function describePatches(factory: StorageFactory): void {
  const patch = {
    teamId: 'T1',
    channelId: 'C1',
    name: 'app-20261225-ab12',
    repo: 'org/app',
    baseCommit: 'a'.repeat(40),
    objectKey: 'patches/123',
    hash: 'b'.repeat(64),
    expiresAt: 1_800_000_000_123,
  }

  it('scopes named patches to both the workspace and the channel', async () => {
    const { patches } = await fresh(factory)
    for (const record of [patch, { ...patch, teamId: 'T2' }, { ...patch, channelId: 'C2' }]) {
      const { teamId, channelId, name } = record
      expect(await patches.get(teamId, channelId, name)).toBeUndefined()
      expect((await patches.create(record)).applied).toBe(true)
      expect(await patches.get(teamId, channelId, name)).toEqual(record)
    }
  })

  it('never overwrites a named patch when two saves race', async () => {
    const { patches } = await fresh(factory)
    const records = [patch, { ...patch, objectKey: 'patches/456' }]
    const results = await Promise.all(records.map(row => patches.create(row)))
    expect(results.filter(result => result.applied)).toHaveLength(1)
    expect(await patches.get(patch.teamId, patch.channelId, patch.name)).toEqual(
      records[results.findIndex(result => result.applied)],
    )
  })
}

const sandbox = (over: Partial<ThreadSandbox> = {}): ThreadSandbox => ({
  ...{ conversation: '["T","C1","1.1"]', agent: 'managed-agents', sandboxId: 'sess-1' },
  ...{ cursor: 'e7', state: 'idle', startedAt: 1000, lastRunEndedAt: 2000, commit: 'c0ffee' },
  snapshot: {
    ...{ environmentId: 'env-1', agent: 'managed-agents', provider: 'anthropic', model: 'm' },
    ...{ effort: 'high', setupScript: 'true', variables: [{ name: 'A', value: '1' }] },
  },
  results: [{ at: 2000, text: 'done' }],
  ...over,
})

function describeCaptureClaim(factory: StorageFactory): void {
  it('replaces a capture claim only on the exact current record', async () => {
    const { threadSandboxes: store } = await fresh(factory)
    const idle = sandbox()
    const stopped = { ...idle, state: 'stopped' as const, capturePendingUntil: 10_000 }
    await store.put(idle)
    const claims = await Promise.all([
      store.replaceIfCurrent(idle, stopped),
      store.replaceIfCurrent(idle, stopped),
    ])
    expect(claims.sort()).toEqual([false, true])
    expect(await store.get(idle.conversation)).toEqual(stopped)
    const next = sandbox({ sandboxId: 'new', state: 'active' })
    await store.put(next)
    expect(await store.replaceIfCurrent(stopped, { ...stopped, capturePendingUntil: 0 })).toBe(
      false,
    )
    expect(await store.get(idle.conversation)).toEqual(next)
  })
}

function describeThreadSandboxes(factory: StorageFactory): void {
  describe('thread sandboxes', () => {
    it('allows just one worker to stop the observed idle session', async () => {
      const { threadSandboxes: store } = await fresh(factory)
      const idle = sandbox()
      await store.put(idle)
      const results = await Promise.all([store.stopIfIdle(idle), store.stopIfIdle(idle)])
      expect(results.sort()).toEqual([false, true])
      expect(await store.get(idle.conversation)).toEqual({ ...idle, state: 'stopped' })
      for (const next of [sandbox({ state: 'active' }), sandbox({ sandboxId: 'new' })]) {
        await store.put(next)
        expect(await store.stopIfIdle(idle)).toBe(false)
        expect(await store.get(idle.conversation)).toEqual(next)
      }
    })

    describeCaptureClaim(factory)

    it('round-trips one per conversation; a put replaces it', async () => {
      const { threadSandboxes } = await fresh(factory)
      const { conversation } = sandbox()
      expect(await threadSandboxes.get(conversation)).toBeUndefined()
      await threadSandboxes.put(sandbox())
      expect(await threadSandboxes.get(conversation)).toEqual(sandbox())
      // Optional fields the next one lacks do not survive.
      const next: ThreadSandbox = {
        ...{ conversation, agent: 'pi', sandboxId: 'box-2', state: 'active' },
        ...{ startedAt: 3000, results: [] },
      }
      await threadSandboxes.put(next)
      expect(await threadSandboxes.get(conversation)).toEqual(next)
    })

    it('lists the ones of every conversation', async () => {
      const { threadSandboxes } = await fresh(factory)
      expect(await threadSandboxes.list()).toEqual([])
      const other = sandbox({ conversation: '["T","C1","1.10"]', state: 'stopped' })
      await threadSandboxes.put(other)
      await threadSandboxes.put(sandbox())
      const listed = await threadSandboxes.list()
      expect(listed).toHaveLength(2)
      expect(listed).toEqual(expect.arrayContaining([sandbox(), other]))
    })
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
