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

/** Integrity port contract: atomic claim, all-or-nothing settle, compare-and-set transition. */
export function describeIntegrityContract(factory: StorageFactory): void {
  describe('integrity ports', () => {
    claimTests(factory)
    atomicTests(factory)
  })
}
