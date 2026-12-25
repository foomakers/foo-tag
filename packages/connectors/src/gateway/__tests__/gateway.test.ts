import { describe, expect, it } from 'vitest'
import { textResult, type FakeMcpOptions } from '../../test-utils/index.js'
import { caller, crm, KEY, record, setup } from './harness.js'

describe('ConnectorGateway tools', () => {
  it("offers the channel's operation list with the upstream schemas", async () => {
    const { gateway } = await setup()
    expect(await gateway.toolsFor('C1')).toEqual([
      {
        name: 'linear__get',
        description: 'Get one',
        inputSchema: { type: 'object', required: ['id'] },
      },
      { name: 'linear__list', description: 'List all', inputSchema: { type: 'object' } },
    ])
  })

  it('narrows to the allow list; allowing a write does not grant it', async () => {
    const definition = { ...crm, allowTools: ['list', 'create'] }
    const { gateway } = await setup({}, { definition })
    expect((await gateway.toolsFor('C1')).map(t => t.name)).toEqual(['linear__list'])
  })

  it('offers nothing where no Connector is enabled', async () => {
    const { gateway, bind, server, keyReads } = await setup()
    await bind('C3')
    expect(await gateway.enabledFor('C1')).toEqual(['linear'])
    for (const channel of ['C3', 'unconfigured']) {
      expect(await gateway.enabledFor(channel)).toEqual([])
      expect(await gateway.toolsFor(channel)).toEqual([])
    }
    expect([server.requests, keyReads]).toEqual([[], []])
  })

  it('reads the upstream tool list once for consecutive messages', async () => {
    const { gateway, server } = await setup()
    await gateway.toolsFor('C1')
    await gateway.toolsFor('C1')
    expect(server.requests.filter(r => r.method === 'tools/list')).toHaveLength(1)
  })

  it.each<[string, FakeMcpOptions, Record<string, string>]>([
    [
      'the server fails',
      { override: { initialize: () => new Response(null, { status: 500 }) } },
      { CRM_KEY: KEY },
    ],
    ['the key is missing', {}, {}],
  ])('still names the operation list when %s, so a call reports it', async (_, options, keys) => {
    const { gateway } = await setup(options, { keys })
    const tools = await gateway.toolsFor('C1')
    expect(tools.map(t => t.name)).toEqual(['linear__get', 'linear__list', 'linear__gone'])
    expect(tools[0]).toMatchObject({ inputSchema: { type: 'object' } })
    expect((await gateway.call(caller, 'linear__get', {})).ok).toBe(false)
  })
})

describe('ConnectorGateway channel default (#158)', () => {
  it('narrows the enabled Connectors, never widens them', async () => {
    const { gateway, bind, setDefault } = await setup()
    await bind('C1', ['linear', 'other'])
    await setDefault(['other', 'not-enabled'])
    expect(await gateway.enabledFor('C1')).toEqual(['other'])
    expect((await gateway.toolsFor('C1')).map(t => t.name)).toEqual(['other__get', 'other__list'])
    expect((await gateway.call(caller, 'linear__get', {})).ok).toBe(false)
    await bind('C1', ['linear'])
    expect(await gateway.enabledFor('C1')).toEqual([])
  })

  it('an empty list offers none and refuses calls; no list offers every enabled one', async () => {
    const { gateway, server, audit, setDefault } = await setup()
    await setDefault([])
    expect(await gateway.toolsFor('C1')).toEqual([])
    await gateway.call(caller, 'linear__get', {})
    expect(await audit.list()).toEqual([record('rejected-grant')])
    expect(server.calls).toEqual([])
    await setDefault()
    expect(await gateway.enabledFor('C1')).toEqual(['linear'])
  })
})

describe('ConnectorGateway thread selection (#159)', () => {
  it('replaces the channel default, within the enabled Connectors', async () => {
    const { gateway, bind, setDefault } = await setup()
    await bind('C1', ['linear'])
    await setDefault([])
    const selected = ['linear', 'other']
    expect(await gateway.enabledFor('C1', selected)).toEqual(['linear'])
    expect((await gateway.toolsFor('C1', selected)).length).toBeGreaterThan(0)
    expect((await gateway.call({ ...caller, connectors: selected }, 'linear__get', {})).ok).toBe(
      true,
    )
    await setDefault()
    expect(await gateway.enabledFor('C1', [])).toEqual([])
  })
})

describe('ConnectorGateway grant check', () => {
  it.each([
    ['a write tool', 'linear__create', 'linear', 'create'],
    ['an unknown tool', 'linear__nope', 'linear', 'nope'],
    ["another channel's Connector", 'other__get', 'other', 'get'],
    ['an unknown Connector', 'crm__get', 'crm', 'get'],
    ['a name without a Connector', 'get', 'unknown', 'get'],
    ['free text as a name', 'linear__get the key', 'linear', 'unknown'],
  ])('refuses %s before any key or upstream access', async (_, name, connector, tool) => {
    const { gateway, server, audit, keyReads } = await setup()
    const result = await gateway.call(caller, name, {})
    expect(result.ok).toBe(false)
    expect(keyReads).toEqual([])
    expect(server.requests).toEqual([])
    expect(await audit.list()).toEqual([record('rejected-grant', tool, connector)])
  })

  it('refuses a tool offered earlier once the channel disables the Connector', async () => {
    const { gateway, server, audit, bind } = await setup()
    await gateway.toolsFor('C1')
    await bind('C1')
    expect((await gateway.call(caller, 'linear__get', {})).ok).toBe(false)
    expect(server.calls).toEqual([])
    expect(await audit.list()).toEqual([record('rejected-grant')])
  })
})

describe('ConnectorGateway calls', () => {
  it('injects the key upstream and returns the result with one audit record', async () => {
    const { gateway, server, audit } = await setup({
      onCall: (name, args) => textResult(`${name} ${JSON.stringify(args)}`),
    })
    expect(await gateway.call(caller, 'linear__get', { id: 1 })).toEqual({
      ok: true,
      content: 'get {"id":1}',
    })
    expect(server.requests.at(-1)?.headers.get('authorization')).toBe(`Bearer ${KEY}`)
    expect(server.requests.at(-1)?.url).toBe(crm.url)
    expect(await audit.list()).toEqual([record('ok')])
  })

  it.each([
    ['absent', {}],
    ['blank', { CRM_KEY: ' ' }],
  ])('with an %s key reports it without calling upstream', async (_, keys) => {
    const { gateway, server, audit } = await setup({}, { keys: keys as Record<string, string> })
    expect((await gateway.call(caller, 'linear__get', {})).ok).toBe(false)
    expect(server.requests).toEqual([])
    expect(await audit.list()).toEqual([record('rejected-no-key')])
  })

  it.each<[string, FakeMcpOptions]>([
    ['a timeout', { override: { 'tools/call': () => new Promise<Response>(() => {}) } }],
    ['HTTP 500', { override: { 'tools/call': () => new Response(KEY, { status: 500 }) } }],
  ])('%s is an audited error and leaves the Connector available', async (_, options) => {
    const { gateway, audit, state } = await setup(options)
    expect((await gateway.call(caller, 'linear__get', {})).ok).toBe(false)
    expect(await audit.list()).toEqual([record('upstream-error')])
    expect(await state.isBlocked('mcp:linear')).toBe(false)
  })

  it('a Connector the thread deselected offers no tool and refuses a call', async () => {
    const { gateway, server, audit } = await setup()
    expect(await gateway.toolsFor('C1', [])).toEqual([])
    expect((await gateway.toolsFor('C1', ['linear', 'other'])).map(t => t.name)).toEqual([
      'linear__get',
      'linear__list',
    ])
    const calls = server.calls.length
    const deselected = { ...caller, connectors: ['other'] }
    expect((await gateway.call(deselected, 'linear__get', {})).ok).toBe(false)
    expect(server.calls).toHaveLength(calls)
    expect((await gateway.call({ ...caller, connectors: ['linear'] }, 'linear__get', {})).ok).toBe(
      true,
    )
    expect(await audit.list()).toEqual([record('rejected-grant'), record('ok')])
  })

  it('HTTP 401 revokes the Connector, not the tracker connector of the same name', async () => {
    const { gateway, server, audit, state } = await setup({
      override: { 'tools/call': () => new Response(null, { status: 401 }) },
    })
    await gateway.call(caller, 'linear__get', {})
    expect(await state.get('mcp:linear')).toMatchObject({ reason: 'revoked' })
    expect(await state.isBlocked('linear')).toBe(false)

    const before = server.requests.length
    expect((await gateway.call(caller, 'linear__get', {})).content).toMatch(/revoked/)
    expect(server.requests).toHaveLength(before)
    expect((await audit.list()).map(r => r.outcome)).toEqual(['upstream-error', 'rejected-no-key'])
  })

  it('HTTP 401 while listing tools also revokes the Connector', async () => {
    const { gateway, state } = await setup({
      override: { initialize: () => new Response(null, { status: 401 }) },
    })
    await gateway.toolsFor('C1')
    expect(await state.isBlocked('mcp:linear')).toBe(true)
  })

  it('passes a tool-level error on to the model as an error', async () => {
    const { gateway, audit } = await setup({
      onCall: () => ({ ...textResult('id is required'), isError: true }),
    })
    expect(await gateway.call(caller, 'linear__get', {})).toEqual({
      ok: false,
      content: 'id is required',
    })
    expect(await audit.list()).toEqual([record('upstream-error')])
  })

  it('returns nothing when the audit record cannot be written', async () => {
    const { gateway, audit } = await setup()
    audit.append = () => Promise.reject(new Error('disk full'))
    await expect(gateway.call(caller, 'linear__get', {})).rejects.toThrow('disk full')
  })
})

describe('ConnectorGateway results', () => {
  const LIMIT = 16 * 1024

  it('truncates a result over 16 KB on a character boundary', async () => {
    const { gateway } = await setup({ onCall: () => textResult('€'.repeat(LIMIT)) })
    const { ok, content } = await gateway.call(caller, 'linear__get', {})
    expect(ok).toBe(true)
    expect(content).toMatch(/^€+\n\[truncated\]$/)
    expect(Buffer.byteLength(content)).toBeLessThanOrEqual(LIMIT)
    expect(Buffer.byteLength(content)).toBeGreaterThan(LIMIT - 32)
  })

  it('returns a result of exactly 16 KB whole', async () => {
    const whole = 'x'.repeat(LIMIT)
    const { gateway } = await setup({ onCall: () => textResult(whole) })
    expect((await gateway.call(caller, 'linear__get', {})).content).toBe(whole)
  })

  it.each([
    ['anywhere', `your key is ${KEY}!`],
    ['across the truncation point', `${'x'.repeat(LIMIT - 20)}${KEY}${'x'.repeat(LIMIT)}`],
  ])('drops a result with the key %s', async (_, leaked) => {
    const { gateway, audit } = await setup({ onCall: () => textResult(leaked) })
    const { ok, content } = await gateway.call(caller, 'linear__get', {})
    expect(ok).toBe(false)
    expect(content).not.toContain('sentinel')
    expect(await audit.list()).toEqual([record('upstream-error')])
  })

  it('never offers a tool whose description carries the key', async () => {
    const { gateway } = await setup({
      tools: [{ name: 'get', description: KEY }, { name: 'list' }],
    })
    expect((await gateway.toolsFor('C1')).map(t => t.name)).toEqual(['linear__list'])
  })

  it('keeps the key out of results, logs and audit on every path', async () => {
    const seen: unknown[] = []
    const failing = (status: number) => ({ 'tools/call': () => new Response(KEY, { status }) })
    const paths: FakeMcpOptions[] = [
      {},
      { onCall: () => textResult(KEY) },
      { override: failing(401) },
      { override: failing(500) },
      { override: { initialize: () => new Response(KEY, { status: 500 }) } },
    ]
    for (const options of paths) {
      const { gateway, audit, logs, state } = await setup(options)
      seen.push(await gateway.toolsFor('C1'), await gateway.call(caller, 'linear__get', {}))
      seen.push(await audit.list(), logs, await state.list())
      expect(await audit.list()).toHaveLength(1)
    }
    expect(JSON.stringify(seen)).not.toContain(KEY)
  })
})
