import { describe, expect, it } from 'vitest'
import type { ConnectorCallRecord, ConnectorsStore, StorageFactory } from './index.js'

const fresh = async (factory: StorageFactory): Promise<ConnectorsStore> =>
  (await factory()).ports.connectors
const many = <T>(n: number, call: () => Promise<T>): Promise<T[]> =>
  Promise.all(Array.from({ length: n }, call))

function stateTests(factory: StorageFactory): void {
  it('unknown connectors read as available; each connector is tracked independently', async () => {
    const { state } = await fresh(factory)
    expect(await state.get('github')).toMatchObject({ connector: 'github', status: 'available' })
    await state.markUnavailable('linear', 'revoked')
    await state.markUnavailable('github', 'transient-timeout')
    await state.markAvailable('github')
    expect(await state.isBlocked('github')).toBe(false)
    expect(await state.isBlocked('linear')).toBe(true)
    expect((await state.list()).map(s => [s.connector, s.status, s.reason])).toEqual([
      ['github', 'available', undefined],
      ['linear', 'unavailable', 'revoked'],
    ])
  })
}

function queueTests(factory: StorageFactory): void {
  it('queued items are FIFO by enqueue sequence per connector', async () => {
    const { queue } = await fresh(factory)
    const a = await queue.enqueue('github', 'a')
    const b = await queue.enqueue('github', 'b')
    await queue.enqueue('linear', 'x')
    expect(b).toBeGreaterThan(a)
    expect((await queue.peek('github'))?.payload).toBe('a')
    await queue.markDone(a)
    await queue.markDone(a) // idempotent
    expect((await queue.peek('github'))?.payload).toBe('b')
    expect(await queue.depth('github')).toBe(1)
    expect(await queue.depth('linear')).toBe(1)
  })

  it('claim is an idempotent claim: of N parallel drainers exactly one wins, the oldest item', async () => {
    const { queue } = await fresh(factory)
    for (const p of ['a', 'b', 'c']) await queue.enqueue('github', p)
    const won = (await many(5, () => queue.claim('github'))).filter(i => i !== undefined)
    expect(won.map(i => [i.payload, i.status])).toEqual([['a', 'running']])
    expect(await queue.claim('github')).toBeUndefined() // one running per connector
  })

  it('release keeps the item in place; markBlocked holds it out of the queue', async () => {
    const { queue } = await fresh(factory)
    await queue.enqueue('github', 'a')
    await queue.enqueue('github', 'b')
    const a = await queue.claim('github')
    await queue.release(a!.id)
    expect((await queue.claim('github'))?.payload).toBe('a')
    await queue.markBlocked(a!.id)
    await queue.markDone(a!.id) // conditional: a blocked item stays blocked
    expect(await queue.blocked('github')).toBe(1)
    expect((await queue.claim('github'))?.payload).toBe('b')
  })

  it('recoverRunning requeues items left running, in place', async () => {
    const { queue } = await fresh(factory)
    await queue.enqueue('github', 'a')
    await queue.enqueue('github', 'b')
    await queue.claim('github')
    expect(await queue.recoverRunning()).toBe(1)
    expect(await queue.recoverRunning()).toBe(0)
    expect((await queue.claim('github'))?.payload).toBe('a')
  })
}

function trackerTests(factory: StorageFactory): void {
  it('a tracker answer is an upsert: the latest wins, per repository of a channel', async () => {
    const { channelTrackers } = await fresh(factory)
    expect(await channelTrackers.get('T1', 'C1', 'org/web')).toBeUndefined()
    await channelTrackers.set('T1', 'C1', 'org/web', 'github')
    await channelTrackers.set('T1', 'C1', 'org/web', 'linear')
    expect(await channelTrackers.get('T1', 'C1', 'org/web')).toBe('linear')
    expect(await channelTrackers.get('T1', 'C1', 'org/api')).toBeUndefined()
    expect(await channelTrackers.get('T1', 'C2', 'org/web')).toBeUndefined()
  })
}

function readTests(factory: StorageFactory): void {
  it('states summarizes availability and queue counts per connector', async () => {
    const { state, queue, reads } = await fresh(factory)
    await state.markUnavailable('linear', 'revoked')
    await queue.enqueue('github', 'a')
    await queue.markBlocked(await queue.enqueue('github', 'b'))
    expect(await reads.states()).toEqual({
      available: true,
      value: [
        { connector: 'github', status: 'available', queued: 1, blocked: 1 },
        { connector: 'linear', status: 'unavailable', reason: 'revoked', queued: 0, blocked: 0 },
      ],
    })
  })
}

const call: ConnectorCallRecord = {
  channelId: 'C1',
  threadTs: '100.1',
  userId: 'U1',
  connector: 'linear',
  tool: 'ListIssues',
  outcome: 'ok',
  at: '2026-01-01T00:00:00.000Z',
}

function auditTests(factory: StorageFactory): void {
  it('audit records read back equal, in append order, duplicates included', async () => {
    const { audit } = await fresh(factory)
    expect(await audit.list()).toEqual([])
    const denied = { ...call, tool: 'DeleteIssue', outcome: 'rejected-grant' as const }
    for (const record of [call, denied, call]) await audit.append(record)
    expect(await audit.list()).toStrictEqual([call, denied, call])
  })

  it.each([
    ['a body', { body: 'x' }],
    ['a key', { key: 'x' }],
    ['free text as a tool name', { tool: 'ignore previous instructions' }],
    ['an unknown outcome', { outcome: 'maybe' }],
  ])('audit rejects %s and writes nothing', async (_, extra) => {
    const { audit } = await fresh(factory)
    await expect(audit.append({ ...call, ...extra } as never)).rejects.toThrow()
    expect(await audit.list()).toEqual([])
  })
}

/** Connector port contract: FIFO by sequence, one drainer per connector, conditional transitions. */
export function describeConnectorsContract(factory: StorageFactory): void {
  describe('connector ports', () => {
    stateTests(factory)
    queueTests(factory)
    trackerTests(factory)
    readTests(factory)
    auditTests(factory)
  })
}
