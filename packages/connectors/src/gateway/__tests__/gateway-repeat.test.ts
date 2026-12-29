import { describe, expect, it } from 'vitest'
import { textResult, type FakeMcpOptions } from '../../test-utils/index.js'
import { caller, setup, writable } from './harness.js'

const later = { ...caller, turnId: 'turn-2' }
const input = { name: 'Acme', tags: ['a', 'b'] }
const writes = (options: FakeMcpOptions = {}) => setup(options, { definition: writable })
/** The server applies the write but its answer never arrives. */
const hanging: FakeMcpOptions = {
  override: { 'tools/call': () => new Promise<Response>(() => {}) },
}

describe('repeating an uncertain write', () => {
  it('is never sent again: same turn, redelivered turn, later turn', async () => {
    const { gateway, server, audit } = await writes(hanging)
    const first = await gateway.call(caller, 'linear__create', input)
    server.options.override = {}
    for (const who of [caller, caller, later]) {
      const again = await gateway.call(who, 'linear__create', { tags: ['a', 'b'], name: 'Acme' })
      expect(again).toEqual({
        ok: false,
        content: expect.stringMatching(/outcome unknown/),
        operation: first.operation,
      })
    }
    expect(server.calls).toEqual(['create'])
    expect((await audit.list()).map(r => r.outcome)).toEqual([
      'uncertain',
      'not-sent',
      'not-sent',
      'not-sent',
    ])
  })

  it.each([
    ['another input', caller, 'linear__create', { ...input, name: 'Beta' }],
    ['another thread', { ...caller, threadTs: '200.1' }, 'linear__create', input],
    ['another tool', caller, 'linear__put', input],
  ])('%s is a new operation', async (_, who, tool, args) => {
    const { gateway, server } = await writes(hanging)
    await gateway.call(caller, 'linear__create', input)
    server.options.override = {}
    expect(await gateway.call(who, tool, args)).toMatchObject({ ok: true, operation: { id: 2 } })
  })

  it('an idempotent tool is sent again on the same row', async () => {
    const { gateway, server, integrity, events } = await writes(hanging)
    expect((await gateway.call(caller, 'linear__put', input)).operation).toMatchObject({
      id: 1,
      keyed: true,
      state: 'uncertain',
    })
    server.options.override = {}
    expect(await gateway.call(later, 'linear__put', input)).toMatchObject({
      ok: true,
      operation: { id: 1, state: 'succeeded' },
    })
    expect(server.calls).toEqual(['put', 'put'])
    expect(events.slice(4)).toEqual(['found uncertain', 'in_flight', 'upstream', 'succeeded'])
    expect((await integrity.getOperation(1))?.idempotencyKey).toEqual(expect.any(String))
  })
})

describe('repeating a settled write', () => {
  it.each([
    ['succeeded', false],
    ['failed', true],
  ])('%s in this turn returns the recorded outcome, unsent', async (state, isError) => {
    const { gateway, server } = await writes({
      onCall: () => ({ ...textResult('answer'), isError }),
    })
    await gateway.call(caller, 'linear__create', input)
    expect(await gateway.call(caller, 'linear__create', input)).toMatchObject({
      ok: !isError,
      operation: { id: 1, state },
    })
    expect(server.calls).toEqual(['create'])
  })

  it('a later turn may ask for it again; redelivering the first turn sends nothing', async () => {
    const { gateway, server } = await writes()
    await gateway.call(caller, 'linear__create', input)
    expect((await gateway.call(later, 'linear__create', input)).operation?.id).toBe(2)
    expect((await gateway.call(caller, 'linear__create', input)).operation?.id).toBe(1)
    expect(server.calls).toEqual(['create', 'create'])
  })
})

describe('a write interrupted by a crash', () => {
  /** Runs the call up to `state` and stops there, as a killed process does. */
  async function interrupted(state: 'planned' | 'in_flight') {
    const context = await writes()
    const { ledger, gateway } = context
    const { transitionOperation } = ledger
    ledger.transitionOperation = async (id, move, extras) => {
      if (state === 'planned') throw new Error('killed')
      await transitionOperation(id, move, extras)
      throw new Error('killed')
    }
    await gateway.call(caller, 'linear__create', input).catch(() => undefined)
    ledger.transitionOperation = transitionOperation
    return context
  }

  it.each([
    ['the redelivered turn', caller, 1],
    ['a later turn', later, 2],
  ])('before it left is sent once by %s', async (_, who, id) => {
    const { gateway, server, integrity } = await interrupted('planned')
    expect(server.calls).toEqual([])
    const settled = { ok: true, operation: { id, state: 'succeeded' } }
    expect(await gateway.call(who, 'linear__create', input)).toMatchObject(settled)
    expect(await gateway.call(who, 'linear__create', input)).toMatchObject(settled)
    expect(server.calls).toEqual(['create'])
    if (id === 2) expect((await integrity.getOperation(1))?.state).toBe('failed')
  })

  it.each([
    ['the redelivered turn', caller],
    ['a later turn', later],
  ])('after it may have left is not sent by %s', async (_, who) => {
    const { gateway, server, integrity } = await interrupted('in_flight')
    expect(await gateway.call(who, 'linear__create', input)).toMatchObject({
      ok: false,
      operation: { id: 1, state: 'uncertain' },
    })
    // `status` lists uncertain rows only.
    expect((await integrity.getOperation(1))?.state).toBe('uncertain')
    expect(server.calls).toEqual([])
  })
})

it('of parallel identical calls exactly one is sent', async () => {
  const { gateway, server } = await writes()
  const turns = Array.from({ length: 5 }, (_, i) => ({ ...caller, turnId: `t${i % 2}` }))
  await Promise.all(turns.map(who => gateway.call(who, 'linear__create', input)))
  expect(server.calls).toEqual(['create'])
})
