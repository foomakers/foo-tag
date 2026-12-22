import { describe, expect, it } from 'vitest'
import type { RawEventKey, SlackStore, StorageFactory } from './index.js'

const fresh = async (factory: StorageFactory): Promise<SlackStore> => (await factory()).ports.slack

const key: RawEventKey = { teamId: 'T', channelId: 'C', eventId: 'Ev1' }

/** Slack port contract: the raw event log's idempotency key and refusal claim. */
export function describeSlackContract(factory: StorageFactory): void {
  describe('slack ports', () => {
    it('persist is an idempotent claim: of concurrent deliveries exactly one is new', async () => {
      const { rawEvents } = await fresh(factory)
      const results = await Promise.all([1, 2, 3, 4].map(n => rawEvents.persist(key, { n }, false)))
      expect(results.filter(r => r.isNew)).toHaveLength(1)
      expect((await rawEvents.persist({ ...key, eventId: 'Ev2' }, {}, false)).isNew).toBe(true)
    })

    it('a change stays pending until cleared; a retry never re-marks it', async () => {
      const { rawEvents } = await fresh(factory)
      expect(await rawEvents.isChangePending(key)).toBe(false)
      await rawEvents.persist(key, {}, true)
      expect(await rawEvents.isChangePending(key)).toBe(true)
      await Promise.all([rawEvents.clearChangePending(key), rawEvents.clearChangePending(key)])
      await rawEvents.persist(key, {}, true)
      expect(await rawEvents.isChangePending(key)).toBe(false)
    })

    it('a deferred refusal is claimed by exactly one concurrent caller', async () => {
      const { rawEvents } = await fresh(factory)
      expect(await rawEvents.claimRefusal(key)).toBeUndefined()
      await Promise.all([rawEvents.deferRefusal(key, 't1'), rawEvents.deferRefusal(key, 't2')])
      const claims = await Promise.all([1, 2, 3].map(() => rawEvents.claimRefusal(key)))
      const won = claims.filter(c => c !== undefined)
      expect(won).toHaveLength(1)
      expect(['t1', 't2']).toContain(won[0])
      await rawEvents.deferRefusal(key, 't3')
      expect(await rawEvents.claimRefusal(key)).toBe('t3')
    })
  })
}
