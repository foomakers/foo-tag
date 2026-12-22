import { describe, expect, it, vi } from 'vitest'
import { openDb } from '@learnn/shared'
import { TelegramApi } from '../api.js'
import { TelegramEventLog } from '../event-log.js'
import { createPoller } from '../transport.js'
import { FakeTelegram } from '../test-utils/index.js'
import type { TgUpdate } from '../types.js'

const msg = (id: number): TgUpdate => ({
  update_id: id,
  message: { message_id: id, chat: { id: -100 }, text: `m${id}` },
})

function setup(handle: (u: TgUpdate) => Promise<void> = async () => {}) {
  const fake = new FakeTelegram()
  const db = openDb(':memory:')
  const log = new TelegramEventLog(db)
  const api = new TelegramApi({ token: '1:t', fetch: fake.fetch })
  const handled: number[] = []
  const warnings: unknown[] = []
  const poller = createPoller({
    api,
    log,
    handle: async u => {
      await handle(u)
      handled.push(u.update_id)
    },
    logger: { warn: (o: unknown) => warnings.push(o), error: () => {} },
    backoff: { minMs: 1, maxMs: 2 },
    timeoutSec: 0,
  })
  return { fake, db, log, poller, handled, warnings }
}

describe('long-polling transport', () => {
  it('persists each update, then advances the offset, then handles it', async () => {
    const order: string[] = []
    const t = setup(async u => {
      order.push(`handle:${u.update_id}:${t.log.offset()}:${t.log.has(u.update_id)}`)
    })
    t.fake.enqueue(msg(5))
    void t.poller.start()
    await vi.waitFor(() => expect(t.handled).toEqual([5]))
    await vi.waitFor(() =>
      expect(t.fake.callsOf('getUpdates').some(c => c.params['offset'] === 6)).toBe(true),
    )
    await t.poller.stop()
    expect(order).toEqual(['handle:5:6:true'])
  })

  it('replays an update persisted before a crash exactly once', async () => {
    const t = setup()
    t.log.persist(msg(9)) // crash after persist, before offset advance and handling
    t.fake.enqueue(msg(9)) // Telegram redelivers it: offset never moved
    void t.poller.start()
    await vi.waitFor(() => expect(t.handled).toEqual([9]))
    await new Promise(r => setTimeout(r, 20))
    await t.poller.stop()
    expect(t.handled).toEqual([9])
    expect(t.log.offset()).toBe(10)
  })

  it('does not handle an already processed redelivery again', async () => {
    const t = setup()
    t.fake.enqueue(msg(3))
    void t.poller.start()
    await vi.waitFor(() => expect(t.handled).toEqual([3]))
    await t.poller.stop()
    t.fake.script('getUpdates', { status: 200, body: { ok: true, result: [msg(3)] } })
    const again = setup()
    again.log.persist(msg(3))
    again.log.markProcessed(3)
    again.fake.enqueue(msg(3))
    void again.poller.start()
    await new Promise(r => setTimeout(r, 30))
    await again.poller.stop()
    expect(again.handled).toEqual([])
  })

  it('keeps an update whose handler failed pending for the next start', async () => {
    let fail = true
    const t = setup(async () => {
      if (fail) throw new Error('boom')
    })
    t.fake.enqueue(msg(4))
    void t.poller.start()
    await vi.waitFor(() => expect(t.log.offset()).toBe(5))
    await t.poller.stop()
    expect(t.log.pending().map(u => u.update_id)).toEqual([4])
    fail = false
    void t.poller.start()
    await vi.waitFor(() => expect(t.handled).toEqual([4]))
    await t.poller.stop()
  })

  it('logs a group migrated to a supergroup', async () => {
    const t = setup()
    t.fake.enqueue({
      update_id: 1,
      message: { message_id: 1, chat: { id: -100 }, migrate_to_chat_id: -200 },
    })
    void t.poller.start()
    await vi.waitFor(() => expect(t.warnings.length).toBe(1))
    await t.poller.stop()
    expect(t.warnings[0]).toMatchObject({ from: -100, to: -200 })
  })

  it('backs off on API errors and recovers, then stops cleanly', async () => {
    const t = setup()
    t.fake.script('getUpdates', { throws: new Error('net') })
    t.fake.script('getUpdates', { status: 502, body: { ok: false, error_code: 502 } })
    t.fake.enqueue(msg(1))
    void t.poller.start()
    await vi.waitFor(() => expect(t.handled).toEqual([1]))
    await t.poller.stop()
    const calls = t.fake.callsOf('getUpdates').length
    await new Promise(r => setTimeout(r, 20))
    expect(t.fake.callsOf('getUpdates').length).toBe(calls)
  })

  it('handles a callback_query while an earlier message is still being processed (F1)', async () => {
    let release: () => void = () => {}
    const gate = new Promise<void>(resolve => (release = resolve))
    const t = setup(async u => {
      if (u.message) await gate // a skill run: process() resolves only when it ends
    })
    t.fake.enqueue(msg(1))
    t.fake.enqueue({
      update_id: 2,
      callback_query: { id: 'cb', from: { id: 7 }, data: 'q:1:0', message: msg(1).message! },
    })
    void t.poller.start()
    await vi.waitFor(() => expect(t.handled).toEqual([2]))
    expect(t.handled).not.toContain(1)
    release()
    await vi.waitFor(() => expect(t.handled).toEqual([2, 1]))
    await t.poller.stop()
  })

  it('serializes messages of one chat and runs other chats concurrently (F1)', async () => {
    const order: string[] = []
    let release: () => void = () => {}
    const gate = new Promise<void>(resolve => (release = resolve))
    const t = setup(async u => {
      order.push(`start:${u.update_id}`)
      if (u.update_id === 1) await gate
    })
    const other = (id: number): TgUpdate => ({
      update_id: id,
      message: { message_id: id, chat: { id: -200 }, text: 'x' },
    })
    for (const u of [msg(1), msg(2), other(3)]) t.fake.enqueue(u)
    void t.poller.start()
    await vi.waitFor(() => expect(t.handled).toEqual([3]))
    expect(order).toEqual(['start:1', 'start:3'])
    release()
    await vi.waitFor(() => expect(t.handled).toEqual([3, 1, 2]))
    await t.poller.stop()
  })

  it('retries a failed update in-process (F3)', async () => {
    let calls = 0
    const t = setup(async () => {
      if (++calls < 3) throw new Error('transient')
    })
    t.fake.enqueue(msg(8))
    void t.poller.start()
    await vi.waitFor(() => expect(t.handled).toEqual([8]))
    await t.poller.stop()
    expect(calls).toBe(3)
    expect(t.log.pending()).toEqual([])
  })
})
