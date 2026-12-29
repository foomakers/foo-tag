import { describe, expect, it } from 'vitest'
import type { InputCandidate, RunCheckpoint, StorageFactory, ThreadRun } from './index.js'

const fresh = async (factory: StorageFactory) => (await factory()).ports

const thread = { teamId: 'T1', channelId: 'C1', threadTs: '100.0' }
const input = (n: number, over: Partial<InputCandidate> = {}): InputCandidate => ({
  ...thread,
  eventId: `E${n}`,
  text: `secret ${n}`,
  authorId: `U${n}`,
  eventTs: `${100 + n}.0`,
  messageTs: `${100 + n}.0`,
  ...over,
})
const run = (over: Partial<ThreadRun> = {}): ThreadRun => ({
  ...thread,
  id: 'r1',
  state: 'queued',
  at: '2026-12-24T10:00:00.000Z',
  ...over,
})
const checkpoint: RunCheckpoint = {
  conversation: 'T1:C1:100.0',
  runId: 'run-1',
  sessionId: 's1',
  progressText: 'secret',
  startedAt: 1000,
  continuation: 1,
  answeredToolIds: [],
  posted: false,
}
const ISO = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d+)?Z$/

function inputTraceTests(factory: StorageFactory): void {
  it('traces direct inputs with author and state, never the text', async () => {
    const { inputs, reads } = (await fresh(factory)).collaboration
    await inputs.register(input(1))
    await inputs.register(input(2))
    await inputs.lease(input(2))
    await inputs.consume(input(2))
    await inputs.register(input(3, { threadTs: '200.0' }))
    await inputs.lease(input(3))
    await inputs.consume(input(3))
    await inputs.complete(input(3))
    const read = await reads.inputTraces()
    const traces = read.available ? read.value : []
    const sorted = [...traces].sort((a, b) => a.eventId.localeCompare(b.eventId))
    expect(sorted).toEqual([
      { ...thread, eventId: 'E1', authorId: 'U1', eventTs: '101.0', state: 'pending' },
      {
        ...thread,
        eventId: 'E2',
        authorId: 'U2',
        eventTs: '102.0',
        state: 'consumed',
        consumedAt: expect.stringMatching(ISO),
      },
      {
        ...thread,
        threadTs: '200.0',
        eventId: 'E3',
        authorId: 'U3',
        eventTs: '103.0',
        state: 'completed',
        consumedAt: expect.stringMatching(ISO),
      },
    ])
  })

  it('leaves out passive and revoked inputs, as hasAddressed does', async () => {
    const { inputs, reads } = (await fresh(factory)).collaboration
    await inputs.register(input(1, { passive: true }))
    await inputs.register(input(2))
    await inputs.lease(input(2))
    await inputs.consume(input(2))
    await inputs.remove({ ...thread, messageTs: '102.0', userId: 'U2' })
    expect(await reads.inputTraces()).toEqual({ available: true, value: [] })
  })
}

function runTests(factory: StorageFactory): void {
  it('keeps one record per thread run until it ends', async () => {
    const { session } = await fresh(factory)
    await session.putThreadRun(run())
    await session.putThreadRun(run({ id: 'r2', threadTs: '200.0' }))
    const running = run({ state: 'running', at: '2026-12-24T10:05:00.000Z' })
    await session.putThreadRun(running)
    await session.endThreadRun('r2')
    await session.endThreadRun('r2')
    expect(await session.threadRuns()).toEqual({ available: true, value: [running] })
  })

  it('lists the checkpointed conversations without their text', async () => {
    const { runCheckpoints } = (await fresh(factory)).execution
    await runCheckpoints.put(checkpoint)
    expect(await runCheckpoints.active()).toEqual({
      available: true,
      value: [{ conversation: 'T1:C1:100.0', startedAt: 1000 }],
    })
    await runCheckpoints.delete(checkpoint.conversation, checkpoint.runId)
    expect(await runCheckpoints.active()).toEqual({ available: true, value: [] })
  })
}

function failureTests(factory: StorageFactory): void {
  it('lists failed and uncertain operations since a time, without their input', async () => {
    const { integrity } = await fresh(factory)
    const before = new Date(Date.now() - 60_000)
    const settle = async (runId: string, to: 'failed' | 'uncertain' | 'succeeded') => {
      const op = { runId, type: 'crm.create', input: { name: 'secret' } }
      const id = await integrity.recordPlanned(op)
      await integrity.transitionOperation(id, { from: 'planned', to: 'in_flight' })
      await integrity.transitionOperation(id, { from: 'in_flight', to })
    }
    await settle('r1', 'failed')
    await settle('r2', 'succeeded')
    await settle('r3', 'uncertain')
    await integrity.recordPlanned({ runId: 'r4', type: 'crm.create' })
    const at = expect.stringMatching(ISO)
    expect(await integrity.failuresSince(before)).toEqual({
      available: true,
      value: [
        { runId: 'r1', type: 'crm.create', state: 'failed', at },
        { runId: 'r3', type: 'crm.create', state: 'uncertain', at },
      ],
    })
    const later = new Date(Date.now() + 60_000)
    expect(await integrity.failuresSince(later)).toEqual({ available: true, value: [] })
  })
}

/** Dashboard reads (#160): each is `Readable`, and none returns message text or operation input. */
export function describeDashboardContract(factory: StorageFactory): void {
  describe('dashboard reads', () => {
    inputTraceTests(factory)
    runTests(factory)
    failureTests(factory)

    it('reads an empty store as empty, not as unavailable', async () => {
      const { collaboration, session, execution, integrity } = await fresh(factory)
      const empty = { available: true, value: [] }
      expect(await collaboration.reads.inputTraces()).toEqual(empty)
      expect(await session.threadRuns()).toEqual(empty)
      expect(await execution.runCheckpoints.active()).toEqual(empty)
      expect(await integrity.failuresSince(new Date(0))).toEqual(empty)
    })
  })
}
