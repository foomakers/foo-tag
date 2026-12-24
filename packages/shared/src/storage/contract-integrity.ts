import { describe, expect, it } from 'vitest'
import type { IntegrityStore, StorageFactory } from './index.js'

const verified = (runId: string) => ({
  kind: 'insert' as const,
  row: { runId, type: 'write', status: 'verified' as const },
})

const fresh = async (factory: StorageFactory): Promise<IntegrityStore> =>
  (await factory()).ports.integrity

function claimTests(factory: StorageFactory): void {
  it('idempotent claim: of N parallel claims exactly one wins, the rest are blocked', async () => {
    const store = await fresh(factory)
    const outcomes = await Promise.all(Array.from({ length: 10 }, () => store.claimKey('k', 'r1')))
    expect(outcomes.filter(o => o === 'claimed')).toHaveLength(1)
    expect(outcomes.filter(o => o === 'blocked')).toHaveLength(9)
  })

  it('crash between claim and settle: the started key stays blocked', async () => {
    const store = await fresh(factory)
    expect(await store.claimKey('k', 'r1')).toBe('claimed')
    expect(await store.claimKey('k', 'r1')).toBe('blocked')
    expect(await store.runOperations('r1')).toMatchObject({ startedKeys: ['k'] })
  })

  it('a done key is refused as already-done; a failed or unblocked key can be claimed again', async () => {
    const store = await fresh(factory)
    await store.claimKey('done', 'r1')
    await store.settleKey('done', 'done', verified('r1'))
    expect(await store.claimKey('done', 'r1')).toBe('already-done')
    await store.claimKey('failed', 'r1')
    await store.settleKey('failed', 'failed', {
      kind: 'insert',
      row: { runId: 'r1', type: 'write', status: 'failed' },
    })
    expect(await store.claimKey('failed', 'r1')).toBe('claimed')
    await store.unblockKey('failed')
    expect(await store.claimKey('failed', 'r1')).toBe('claimed')
  })
}

function atomicTests(factory: StorageFactory): void {
  it('settleKey is all-or-nothing: a failing operation write leaves the key started', async () => {
    const store = await fresh(factory)
    await store.claimKey('k', 'r1')
    const broken = { kind: 'insert', row: { runId: 'r1', type: undefined, status: 'verified' } }
    await expect(store.settleKey('k', 'done', broken as never)).rejects.toThrow()
    expect(await store.claimKey('k', 'r1')).toBe('blocked')
    expect((await store.runOperations('r1')).recorded).toEqual([])
  })

  it('transitionOperation is a compare-and-set: of parallel resolvers exactly one settles', async () => {
    const store = await fresh(factory)
    const id = await store.recordPlanned({ runId: 'r1', type: 'write' })
    await store.transitionOperation(id, { from: 'planned', to: 'in_flight' })
    const results = await Promise.all(
      Array.from({ length: 5 }, () =>
        store.transitionOperation(id, { from: 'in_flight', to: 'succeeded' }),
      ),
    )
    expect(results.filter(Boolean)).toHaveLength(1)
    await expect(
      store.transitionOperation(id + 99, { from: 'in_flight', to: 'succeeded' }),
    ).rejects.toThrow(/not found/)
  })
}

const call = (runId: string, callKey = 'c1') => ({
  runId,
  callKey,
  type: 'crm.create_account',
  input: { name: 'Acme' },
})

/** Plan a call and move it to `state`, as the gateway does around the upstream call. */
async function settled(
  store: IntegrityStore,
  runId: string,
  state: 'succeeded' | 'failed' | 'uncertain',
): Promise<number> {
  const { id } = await store.planCall(call(runId))
  await store.transitionOperation(id, { from: 'planned', to: 'in_flight' })
  await store.transitionOperation(id, { from: 'in_flight', to: state })
  return id
}

function planTests(factory: StorageFactory): void {
  it('planCall: of N parallel plans for one key exactly one wins, the rest see its row', async () => {
    const store = await fresh(factory)
    const plans = await Promise.all(
      Array.from({ length: 10 }, (_, i) => store.planCall(call(`r${i}`))),
    )
    const won = plans.filter(p => p.planned)
    expect(won).toHaveLength(1)
    expect(new Set(plans.map(p => p.id))).toEqual(new Set([won[0]!.id]))
  })

  it('planCall records the row as planned; another key is another operation', async () => {
    const store = await fresh(factory)
    const first = await store.planCall({ ...call('r1'), idempotencyKey: 'c1' })
    expect(await store.getOperation(first.id)).toMatchObject({
      runId: 'r1',
      type: 'crm.create_account',
      state: 'planned',
      input: { name: 'Acme' },
      idempotencyKey: 'c1',
    })
    const second = await store.planCall(call('r1', 'c2'))
    expect(second.planned).toBe(true)
    expect(second.id).not.toBe(first.id)
    expect((await store.getOperation(second.id))?.idempotencyKey).toBeNull()
  })

  it.each(['succeeded', 'failed'] as const)(
    'a call settled %s is returned to its own run for good, and planned again by another',
    async state => {
      const store = await fresh(factory)
      const id = await settled(store, 'r1', state)
      const own = { planned: false, id, state, runId: 'r1' }
      expect(await store.planCall(call('r1'))).toEqual(own)
      const again = await store.planCall(call('r2'))
      expect(again).toEqual({ planned: true, id: expect.any(Number) })
      expect(again.id).not.toBe(id)
      expect(await store.planCall(call('r1'))).toEqual(own)
    },
  )
}

function unsettledTests(factory: StorageFactory): void {
  it('an uncertain call blocks every run until it is resolved', async () => {
    const store = await fresh(factory)
    const id = await settled(store, 'r1', 'uncertain')
    const blocked = { planned: false, id, state: 'uncertain', runId: 'r1' }
    expect(await store.planCall(call('r1'))).toEqual(blocked)
    expect(await store.planCall(call('r2'))).toEqual(blocked)
    await store.transitionOperation(id, { from: 'uncertain', to: 'succeeded' })
    expect((await store.planCall(call('r2'))).planned).toBe(true)
  })

  it('crash before settle: the in-flight row blocks, and is listed for recovery', async () => {
    const store = await fresh(factory)
    const { id } = await store.planCall(call('r1'))
    await store.transitionOperation(id, { from: 'planned', to: 'in_flight' })
    expect(await store.planCall(call('r1'))).toMatchObject({ planned: false, state: 'in_flight' })
    expect(await store.planCall(call('r2'))).toMatchObject({ planned: false, id })
    expect(await store.inFlightOperationIds()).toEqual([id])
    await store.transitionOperation(id, { from: 'in_flight', to: 'uncertain' })
    expect(await store.planCall(call('r2'))).toMatchObject({ id, state: 'uncertain' })
  })
}

/** Integrity port contract: atomic claim, all-or-nothing settle, compare-and-set transition. */
export function describeIntegrityContract(factory: StorageFactory): void {
  describe('integrity ports', () => {
    claimTests(factory)
    atomicTests(factory)
    planTests(factory)
    unsettledTests(factory)
  })
}
