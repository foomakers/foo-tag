import { describe, expect, it } from 'vitest'
import type { StorageFactory, TelegramStore } from './index.js'

const fresh = async (factory: StorageFactory): Promise<TelegramStore> =>
  (await factory()).ports.telegram

/** Telegram port contract: reply chains, the update log and its offset, question options. */
export function describeTelegramContract(factory: StorageFactory): void {
  describe('telegram ports', () => {
    it('record is an idempotent claim: of concurrent writers the first thread stays', async () => {
      const { threads } = await fresh(factory)
      expect(await threads.lookup('c', '1')).toBeUndefined()
      await Promise.all(['a', 'b', 'c'].map(t => threads.record('c', '1', t)))
      const won = await threads.lookup('c', '1')
      expect(['a', 'b', 'c']).toContain(won)
      await threads.record('c', '1', 'z')
      expect(await threads.lookup('c', '1')).toBe(won)
      expect(await threads.lookup('other', '1')).toBeUndefined()
    })

    it('persist is an idempotent claim: of concurrent deliveries exactly one is new', async () => {
      const { updates } = await fresh(factory)
      const results = await Promise.all([1, 2, 3].map(() => updates.persist({ update_id: 7 })))
      expect(results.filter(r => r.isNew)).toHaveLength(1)
      expect(await updates.has(7)).toBe(true)
      expect(await updates.has(8)).toBe(false)
    })

    it('pending lists unprocessed updates oldest first until marked processed', async () => {
      const { updates } = await fresh(factory)
      for (const id of [3, 1, 2]) await updates.persist({ update_id: id })
      expect((await updates.pending()).map(u => u.update_id)).toEqual([1, 2, 3])
      await updates.markProcessed(2)
      expect(await updates.isProcessed(2)).toBe(true)
      expect(await updates.isProcessed(1)).toBe(false)
      expect(await updates.pending()).toEqual([{ update_id: 1 }, { update_id: 3 }])
    })

    it('the offset only advances, also under concurrent writers', async () => {
      const { updates } = await fresh(factory)
      expect(await updates.offset()).toBe(0)
      await Promise.all([5, 12, 9].map(o => updates.advanceOffset(o)))
      expect(await updates.offset()).toBe(12)
      await updates.advanceOffset(10)
      expect(await updates.offset()).toBe(12)
    })

    it('question options are replaced per message and read by index', async () => {
      const { questions } = await fresh(factory)
      expect(await questions.option('c', '1', 0)).toBeUndefined()
      await questions.save('c', '1', ['a', 'b'])
      await questions.save('c', '1', ['x', 'y'])
      expect(await questions.option('c', '1', 1)).toBe('y')
      expect(await questions.option('c', '1', 5)).toBeUndefined()
    })
  })
}
