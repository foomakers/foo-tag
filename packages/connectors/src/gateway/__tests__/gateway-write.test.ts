import { describe, expect, it } from 'vitest'
import { textResult, type FakeMcpOptions } from '../../test-utils/index.js'
import { caller, KEY, record, setup, writable } from './harness.js'

const writes = (options: FakeMcpOptions = {}, more = {}) =>
  setup(options, { definition: writable, ...more })
const answer = (respond: () => Response | Promise<Response>): FakeMcpOptions => ({
  override: { 'tools/call': respond },
})
const http = (status: number) => answer(() => new Response(KEY, { status }))

describe('Connector writes: grant', () => {
  it('offers the reads and the enabled writes, not a write that is only listed', async () => {
    const { gateway } = await writes()
    expect((await gateway.toolsFor('C1')).map(t => t.name)).toEqual([
      'linear__get',
      'linear__list',
      'linear__create',
      'linear__put',
    ])
  })

  it('offers no write by default', async () => {
    const definition = { ...writable, enabledWrites: [] }
    const { gateway } = await setup({}, { definition })
    expect((await gateway.toolsFor('C1')).map(t => t.name)).toEqual(['linear__get', 'linear__list'])
  })

  it('refuses a write not enabled before key, upstream and ledger', async () => {
    const { gateway, server, audit, keyReads, events } = await writes()
    expect((await gateway.call(caller, 'linear__archive', { id: 1 })).ok).toBe(false)
    expect([keyReads, server.requests, events]).toEqual([[], [], []])
    expect(await audit.list()).toEqual([record('rejected-grant', 'archive')])
  })

  it.each([
    ['without a key', {}, false],
    ['on a revoked Connector', { CRM_KEY: KEY }, true],
  ])('records no operation %s', async (_, keys, revoked) => {
    const { gateway, state, audit, events } = await writes({}, { keys })
    if (revoked) await state.markUnavailable('mcp:linear', 'revoked')
    expect((await gateway.call(caller, 'linear__create', {})).ok).toBe(false)
    expect(events).toEqual([])
    expect(await audit.list()).toEqual([record('rejected-no-key', 'create')])
  })
})

describe('Connector writes: ledger', () => {
  it('records the row before the call and settles it, without asking', async () => {
    const { gateway, integrity, audit, events } = await writes({ onCall: () => textResult('A-1') })
    const input = { name: 'Acme' }
    expect(await gateway.call(caller, 'linear__create', input)).toEqual({
      ok: true,
      content: 'A-1',
      operation: { id: 1, type: 'linear.create', keyed: false, state: 'succeeded' },
    })
    expect(events).toEqual(['planned', 'in_flight', 'upstream', 'succeeded'])
    expect(await integrity.getOperation(1)).toMatchObject({
      runId: 'turn-1',
      type: 'linear.create',
      state: 'succeeded',
      input,
      idempotencyKey: null,
    })
    expect(await audit.list()).toEqual([record('ok', 'create')])
  })

  it('records no operation for a read', async () => {
    const { gateway, events } = await writes()
    expect(await gateway.call(caller, 'linear__get', {})).toEqual({ ok: true, content: 'get' })
    expect(events).toEqual(['upstream'])
  })

  it.each(['planned', 'in_flight'])('sends nothing when the %s write fails', async step => {
    const { gateway, server, audit, ledger } = await writes()
    const broken = () => Promise.reject(new Error('disk full'))
    if (step === 'planned') ledger.planCall = broken
    else ledger.transitionOperation = broken
    const result = await gateway.call(caller, 'linear__create', {})
    expect(result).toEqual({ ok: false, content: expect.stringMatching(/not sent/) })
    expect(server.requests).toEqual([])
    expect(await audit.list()).toEqual([record('not-sent', 'create')])
  })
})

describe('Connector writes: outcome', () => {
  const rpcError = () =>
    Response.json({ jsonrpc: '2.0', id: 2, error: { code: -32602, message: KEY } })

  it.each<[string, FakeMcpOptions]>([
    ['HTTP 401', http(401)],
    ['HTTP 403', http(403)],
    ['HTTP 422', http(422)],
    ['a JSON-RPC error', answer(rpcError)],
    ['a tool error', { onCall: () => ({ ...textResult('name is required'), isError: true }) }],
  ])('%s is a definite refusal: failed', async (_, options) => {
    const { gateway, integrity, audit } = await writes(options)
    const result = await gateway.call(caller, 'linear__create', {})
    expect(result).toMatchObject({ ok: false, operation: { id: 1, state: 'failed' } })
    expect((await integrity.getOperation(1))?.state).toBe('failed')
    expect(await audit.list()).toEqual([record('upstream-error', 'create')])
  })

  it('passes a tool error on to the model', async () => {
    const onCall = () => ({ ...textResult('name is required'), isError: true })
    const { gateway } = await writes({ onCall })
    expect((await gateway.call(caller, 'linear__create', {})).content).toBe('name is required')
  })

  it.each<[string, FakeMcpOptions]>([
    ['a timeout', answer(() => new Promise<Response>(() => {}))],
    ['a network failure', answer(() => Promise.reject(new TypeError('fetch failed')))],
    ['HTTP 408', http(408)],
    ['HTTP 429', http(429)],
    ['HTTP 500', http(500)],
    ['an unreadable answer', answer(() => new Response('<p>ok</p>'))],
  ])('%s leaves the outcome unknown: uncertain', async (_, options) => {
    const { gateway, integrity, audit } = await writes(options)
    expect(await gateway.call(caller, 'linear__create', {})).toEqual({
      ok: false,
      content: expect.stringMatching(/outcome unknown/),
      operation: { id: 1, type: 'linear.create', keyed: false, state: 'uncertain' },
    })
    expect((await integrity.getOperation(1))?.state).toBe('uncertain')
    expect(await audit.list()).toEqual([record('uncertain', 'create')])
  })
})

describe('Connector writes: after the call', () => {
  it('reports an outcome it could not record as unknown', async () => {
    const { gateway, server, ledger, integrity } = await writes()
    const { transitionOperation } = ledger
    ledger.transitionOperation = (id, move, extras) =>
      move.to === 'in_flight'
        ? transitionOperation(id, move, extras)
        : Promise.reject(new Error('disk full'))
    const result = await gateway.call(caller, 'linear__create', {})
    expect(result).toMatchObject({ ok: false, operation: { id: 1, state: 'uncertain' } })
    expect(server.calls).toEqual(['create'])
    expect((await integrity.getOperation(1))?.state).toBe('in_flight')
  })

  it('settles a row that another process marked uncertain meanwhile', async () => {
    const context = await writes({
      onCall: () => {
        void context.integrity.transitionOperation(1, { from: 'in_flight', to: 'uncertain' })
        return textResult('A-1')
      },
    })
    const result = await context.gateway.call(caller, 'linear__create', {})
    expect(result).toMatchObject({ ok: true, operation: { state: 'succeeded' } })
    expect((await context.integrity.getOperation(1))?.state).toBe('succeeded')
  })

  it('still returns the outcome when the audit record cannot be written', async () => {
    const { gateway, audit, logs } = await writes()
    audit.append = () => Promise.reject(new Error('disk full'))
    const result = await gateway.call(caller, 'linear__create', {})
    expect(result).toMatchObject({ ok: true, operation: { state: 'succeeded' } })
    expect(logs).toHaveLength(1)
  })

  it('keeps the key out of result, ledger, audit and logs', async () => {
    for (const options of [{ onCall: () => textResult(KEY) }, http(500), http(401)]) {
      const { gateway, integrity, audit, logs } = await writes(options)
      const seen = [await gateway.call(caller, 'linear__create', {}), logs]
      const stored = [await integrity.getOperation(1), await audit.list()]
      expect(JSON.stringify([seen, stored])).not.toContain(KEY)
    }
  })

  it('a result echoing the key is dropped, the write still counts as done', async () => {
    const { gateway } = await writes({ onCall: () => textResult(KEY) })
    const result = await gateway.call(caller, 'linear__create', {})
    expect(result).toMatchObject({ ok: true, operation: { state: 'succeeded' } })
  })
})
