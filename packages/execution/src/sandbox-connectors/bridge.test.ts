import { describe, expect, it } from 'vitest'
import { crm, KEY, requester, setup } from './__tests__/harness.js'
import { sandboxConnectors } from './bridge.js'

const names = async (s: Awaited<ReturnType<typeof setup>>) =>
  (await s.connectors(requester).tools()).map(t => t.name)

describe('sandbox Connector tools', () => {
  it("lists the channel's reads and enabled writes only", async () => {
    const s = await setup()
    const tools = await s.connectors(requester).tools()
    expect(tools.map(t => t.name)).toEqual(['crm__get', 'crm__create'])
    expect(tools[0]).toEqual({
      name: 'crm__get',
      description: 'Get one',
      inputSchema: { type: 'object', required: ['id'] },
    })
  })

  it('has none without a Connector in the channel', async () => {
    const s = await setup()
    await s.bind([])
    expect(await names(s)).toEqual([])
    expect(s.server.requests).toEqual([])
  })

  it('keeps the selection of the thread, for the list and for a call', async () => {
    const s = await setup()
    await s.threads.setThreadSettings(requester, { connectors: [] })
    expect(await names(s)).toEqual([])
    expect((await s.connectors(requester).call('run-1', 'crm__get', {})).ok).toBe(false)
    expect(await s.outcomes()).toEqual([['get', 'rejected-grant']])
  })
})

describe('sandbox Connector call', () => {
  it('answers through the gateway, audited with the thread and the member who asked', async () => {
    const s = await setup()
    const input = { id: 'acme' }
    expect(await s.connectors(requester).call('run-1', 'crm__get', input)).toEqual({
      ok: true,
      content: 'Acme',
    })
    const { channelId, threadTs, userId } = requester
    expect(await s.audit.list()).toMatchObject([
      { channelId, threadTs, userId, connector: 'crm', tool: 'get', outcome: 'ok' },
    ])
  })

  it('records the operations row of a write before the call, under the run', async () => {
    const s = await setup()
    expect(await s.connectors(requester).call('run-1', 'crm__create', { name: 'Acme' })).toEqual({
      ok: true,
      content: 'Acme',
    })
    expect(s.events).toEqual(['key', 'planned', 'upstream'])
    expect(await s.integrity.getOperation(1)).toMatchObject({ runId: 'run-1', state: 'succeeded' })
  })

  it('does not send an uncertain write again', async () => {
    const s = await setup({
      override: { 'tools/call': () => new Response(null, { status: 502 }) },
    })
    const bridge = s.connectors(requester)
    for (const run of ['run-1', 'run-1', 'run-2'])
      expect((await bridge.call(run, 'crm__create', { name: 'Acme' })).ok).toBe(false)
    expect(s.server.calls).toEqual(['create'])
    expect(await s.outcomes()).toEqual([
      ['create', 'uncertain'],
      ['create', 'not-sent'],
      ['create', 'not-sent'],
    ])
  })

  it.each(['crm__archive', 'crm__unlisted', 'other__get', 'bash'])(
    'refuses %s before any key is read',
    async tool => {
      const s = await setup()
      const result = await s.connectors(requester).call('run-1', tool, {})
      expect(result).toEqual({ ok: false, content: `tool ${tool} is not available` })
      expect(s.events).toEqual([])
      expect((await s.outcomes()).map(([, outcome]) => outcome)).toEqual(['rejected-grant'])
    },
  )

  it('refuses a tool disabled after the start, before any key is read', async () => {
    const s = await setup()
    const bridge = s.connectors(requester)
    expect(await names(s)).toContain('crm__create')
    s.events.length = 0
    await s.revoke([])
    expect((await bridge.call('run-1', 'crm__create', {})).ok).toBe(false)
    await s.bind([])
    expect((await bridge.call('run-1', 'crm__get', {})).ok).toBe(false)
    expect(s.events).toEqual([])
    expect(await s.outcomes()).toEqual([
      ['create', 'rejected-grant'],
      ['get', 'rejected-grant'],
    ])
  })
})

describe('writes left uncertain', () => {
  const lost = { override: { 'tools/call': () => new Response(null, { status: 502 }) } }
  const write = { id: 1, type: 'crm.create', keyed: false }

  it('are listed for the run, a repeat of an earlier one included', async () => {
    const s = await setup(lost)
    for (const run of ['run-1', 'run-2']) {
      const bridge = s.connectors(requester)
      expect(await bridge.uncertain()).toEqual([])
      await bridge.call(run, 'crm__create', { name: 'Acme' })
      await bridge.call(run, 'crm__create', { name: 'Acme' })
      expect(await bridge.uncertain()).toEqual([write])
    }
  })

  it('wait for a call still in flight', async () => {
    const s = await setup(lost)
    const bridge = s.connectors(requester)
    void bridge.call('run-1', 'crm__create', { name: 'Acme' })
    expect(await bridge.uncertain()).toEqual([write])
  })

  it('leave the list once a retry of an idempotent tool settles them', async () => {
    const s = await setup()
    const operation = { ...write, keyed: true }
    const states = ['uncertain', 'succeeded'] as const
    const answers = states.map(state => ({
      ok: true,
      content: '',
      operation: { ...operation, state },
    }))
    const bridge = sandboxConnectors({
      gateway: { toolsFor: async () => [], call: async () => answers.shift()! },
      selected: async () => undefined,
      logger: { error: (...entry: unknown[]) => void s.logs.push(entry) },
    })(requester)
    await bridge.call('run-1', 'crm__create', {})
    expect(await bridge.uncertain()).toEqual([operation])
    await bridge.call('run-1', 'crm__create', {})
    expect(await bridge.uncertain()).toEqual([])
  })

  it('start from those of the earlier invocations', async () => {
    const s = await setup()
    expect(await s.connectors(requester, [write]).uncertain()).toEqual([write])
  })
})

describe('sandbox Connector failures', () => {
  it.each([
    ['a timeout', () => new Promise<Response>(() => {}), 'timeout'],
    ['an upstream error', () => new Response(KEY, { status: 500 }), 'failed'],
  ])('answers %s as an audited error', async (_, respond, content) => {
    const s = await setup({ override: { 'tools/call': respond } })
    const result = await s.connectors(requester).call('run-1', 'crm__get', {})
    expect(result).toEqual({ ok: false, content: expect.stringContaining(content) })
    expect(await s.outcomes()).toEqual([['get', 'upstream-error']])
    expect(JSON.stringify(result) + (await s.recorded())).not.toContain(KEY)
  })

  it('answers a missing key as an audited error', async () => {
    const s = await setup({}, '')
    expect(await s.connectors(requester).call('run-1', 'crm__get', {})).toEqual({
      ok: false,
      content: 'connector crm has no key configured',
    })
    expect(await s.outcomes()).toEqual([['get', 'rejected-no-key']])
  })

  it('answers and logs a store failure instead of ending the run', async () => {
    const logs: unknown[] = []
    const failing = sandboxConnectors({
      gateway: {
        toolsFor: async () => [],
        call: () => Promise.reject(new Error('store down')),
      },
      selected: async () => undefined,
      logger: { error: (...entry: unknown[]) => void logs.push(entry) },
    })
    expect(await failing(requester).call('run-1', 'crm__get', {})).toEqual({
      ok: false,
      content: 'the connector call failed',
    })
    expect(logs).toHaveLength(1)
  })

  it('says so when a result has no text', async () => {
    const s = await setup({ onCall: () => ({ content: [] }) })
    expect(await s.connectors(requester).call('run-1', `${crm.id}__get`, {})).toEqual({
      ok: true,
      content: '(no content)',
    })
  })
})
