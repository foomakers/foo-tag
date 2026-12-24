import type { ConfigStore, ConnectorDefinition } from '@learnn/shared'
import { InMemorySecrets } from '@learnn/shared/test-utils'
import { openSqliteStorage } from '@learnn/storage-sqlite'
import { describe, expect, it, onTestFinished } from 'vitest'
import { listConnectors, saveConnector, type ConnectorAdminDeps } from '../admin.js'
import { CATALOG } from '../gateway/catalog.js'
import { HttpMcpClient } from '../gateway/mcp-client.js'
import { FakeMcpServer, type FakeMcpOptions } from '../test-utils/index.js'

const KEY = 'sentinel-key-19cd'
const reads = CATALOG.linear.readTools
const url = 'https://mcp.example.com/mcp'
const crm = { id: 'crm', url, on: true, tools: [], channels: ['C1'], key: KEY }
const linear = {
  id: 'linear',
  on: true,
  tools: [
    { name: 'ListIssues', read: true, enabled: true },
    { name: 'CreateIssue', read: false, enabled: true },
  ],
  channels: ['C1', 'C2'],
  key: KEY,
}
const without = <T extends object, K extends keyof T>(value: T, field: K) =>
  Object.fromEntries(Object.entries(value).filter(([name]) => name !== field)) as Omit<T, K>
const status = (code: number): FakeMcpOptions => ({
  override: { initialize: () => new Response(KEY, { status: code }) },
})

function setup(
  options: FakeMcpOptions = {},
  { stored = [] as ConnectorDefinition[], config = {} as Partial<ConfigStore> } = {},
) {
  const { ports, close } = openSqliteStorage()
  onTestFinished(() => close())
  const server = new FakeMcpServer({
    tools: ['ListIssues', 'CreateIssue', 'get', 'put'].map(name => ({ name })),
    ...options,
  })
  const secrets = new InMemorySecrets()
  const logs: unknown[] = []
  const deps: ConnectorAdminDeps = {
    config: { ...ports.config, ...config },
    state: ports.connectors.state,
    secrets,
    environment: {
      channels: [{ channelId: 'C1', connectors: ['env'] }, { channelId: 'C2' }],
      hasKey: ref => ref === 'ENV_KEY',
    },
    client: new HttpMcpClient({ fetch: server.fetch, timeoutMs: 50 }),
    logger: { info: (...entry: unknown[]) => void logs.push(entry[0]) },
  }
  const seeded = Promise.all(stored.map(d => ports.config.putConnector(d)))
  const save = async (change: unknown) => (await seeded, saveConnector(deps, 'g-1', change))
  const view = async (id: string) => {
    await seeded
    return (await listConnectors(deps)).find(c => c.id === id)
  }
  const { state } = ports.connectors
  return { deps, save, view, server, secrets, state, logs, config: ports.config }
}
const env: ConnectorDefinition = {
  id: 'env',
  url,
  keyRef: 'ENV_KEY',
  readTools: ['get', 'list'],
  allowTools: ['get'],
  writeTools: [{ name: 'put', idempotent: true }, { name: 'drop' }],
  enabledWrites: ['put'],
}

describe('Connector list', () => {
  it('offers the catalog switched off, reads ticked, no write on', async () => {
    const { deps, view } = setup()
    expect((await listConnectors(deps)).map(c => c.id)).toEqual(Object.keys(CATALOG).sort())
    const shown = await view('linear')
    expect(shown).toMatchObject({ preset: true, key: null, on: false, channels: [] })
    expect(shown?.tools.filter(t => t.enabled).map(t => t.name)).toEqual(reads)
    expect(shown?.tools.filter(t => !t.read).length).toBeGreaterThan(0)
  })

  it('shows an environment Connector with its channels and tools', async () => {
    const { view } = setup({}, { stored: [env] })
    expect(await view('env')).toEqual({
      id: 'env',
      preset: false,
      url,
      key: { source: 'environment' },
      on: true,
      status: 'available',
      channels: ['C1'],
      tools: [
        { name: 'get', read: true, enabled: true },
        { name: 'list', read: true, enabled: false },
        { name: 'put', read: false, enabled: true },
        { name: 'drop', read: false, enabled: false },
      ],
    })
  })
})

describe('Connector save (AC1, AC3)', () => {
  it('stores an accepted key as a secret and shows tools and channels together', async () => {
    const { save, view, secrets, config } = setup()
    expect(await save(linear)).toEqual({ status: 'saved' })
    const shown = await view('linear')
    expect(shown).toMatchObject({
      key: { source: 'console', hint: '19cd' },
      on: true,
      channels: ['C1', 'C2'],
    })
    expect(shown?.tools.filter(t => t.enabled).map(t => t.name)).toEqual([
      'ListIssues',
      'CreateIssue',
    ])
    const saved = await config.getConnector('linear')
    expect(await secrets.get(saved?.keyRef ?? '')).toBe(KEY)
    expect(JSON.stringify([shown, saved])).not.toContain(KEY)
  })

  it('changes tools and channels without asking for the key again', async () => {
    const { save, view, server, secrets } = setup()
    await save(linear)
    const asked = server.requests.length
    const change = { ...without(linear, 'key'), tools: linear.tools.slice(0, 1), channels: ['C2'] }
    expect(await save(change)).toEqual({ status: 'saved' })
    const shown = await view('linear')
    expect(shown?.tools.filter(t => t.enabled).map(t => t.name)).toEqual(['ListIssues'])
    expect(shown?.channels).toEqual(['C2'])
    expect([server.requests.length, secrets.names.length]).toEqual([asked, 1])
  })

  it('switches off keeping key, tools and channels', async () => {
    const { save, view } = setup()
    await save(linear)
    const before = await view('linear')
    await save({ ...without(linear, 'key'), on: false })
    expect(await view('linear')).toEqual({ ...before, on: false })
  })

  it.each<[string, FakeMcpOptions, string]>([
    ['refuses the key', status(401), 'key-refused'],
    ['forbids the key', status(403), 'key-refused'],
    ['fails', status(503), 'key-unreachable'],
    ['has none of the known tools', { tools: [{ name: 'other' }] }, 'no-tools'],
  ])('saves nothing when the server %s; the previous key stays', async (_, options, outcome) => {
    const { save, server, config, secrets, state, logs } = setup()
    await save(linear)
    const before = await config.getConnector('linear')
    Object.assign(server.options, options)
    expect(await save({ ...linear, key: 'other-key-0000', on: false })).toEqual({ status: outcome })
    expect(await config.getConnector('linear')).toEqual(before)
    expect(await state.isBlocked('mcp:linear')).toBe(false)
    expect([secrets.names.length, logs.length]).toEqual([1, 1])
  })

  it('keeps the previous key when the secrets or the store fail', async () => {
    const { deps, save, config, secrets } = setup()
    await save(linear)
    const before = await config.getConnector('linear')
    const change = { ...linear, key: 'other-key-0000' }
    secrets.failing = true
    await expect(save(change)).rejects.toThrow()
    secrets.failing = false
    const down = { ...deps.config, saveConnector: () => Promise.reject(new Error('store down')) }
    await expect(saveConnector({ ...deps, config: down }, 'g-1', change)).rejects.toThrow('down')
    expect(await config.getConnector('linear')).toEqual(before)
  })

  it('an accepted key reactivates a revoked Connector; other changes do not', async () => {
    const { save, view, state } = setup()
    await save(linear)
    await state.markUnavailable('mcp:linear', 'revoked')
    await save(without(linear, 'key'))
    expect((await view('linear'))?.status).toBe('revoked')
    await save({ ...linear, key: 'other-key-0000' })
    expect((await view('linear'))?.status).toBe('available')
  })

  it('takes over an environment Connector, keeping its key and write settings', async () => {
    const { save, view, config } = setup({}, { stored: [env] })
    const shown = await view('env')
    expect(await save({ id: 'env', on: true, tools: shown?.tools, channels: ['C2'] })).toEqual({
      status: 'saved',
    })
    expect(await config.getConnector('env')).toEqual({ ...env, on: true, channels: ['C2'] })
  })
})

describe('custom server', () => {
  const typed = (name: string, read: boolean, enabled: boolean) => ({ name, read, enabled })

  it('lists its tools when added: all off, all writes until marked read', async () => {
    const { save, view } = setup({
      tools: [{ name: 'get' }, { name: 'put' }, { name: 'bad name' }],
    })
    expect(await save(crm)).toEqual({ status: 'saved' })
    expect((await view('crm'))?.tools).toEqual([
      typed('get', false, false),
      typed('put', false, false),
    ])
    const tools = [typed('get', true, true), typed('put', false, true)]
    await save({ ...without(without(crm, 'key'), 'url'), tools })
    expect((await view('crm'))?.tools).toEqual(tools)
  })

  it('adds the tools found at a key replacement, off, keeping the others as they are', async () => {
    const { save, view, server } = setup({ tools: [{ name: 'get' }] })
    await save(crm)
    server.options.tools = [{ name: 'get' }, { name: 'erase' }]
    await save({ ...without(crm, 'url'), tools: [typed('get', true, true)] })
    expect((await view('crm'))?.tools).toEqual([
      typed('get', true, true),
      typed('erase', false, false),
    ])
  })

  it('never keeps a tool that repeats the key', async () => {
    const { save, view } = setup({ tools: [{ name: 'get' }, { name: KEY }] })
    await save(crm)
    expect((await view('crm'))?.tools.map(t => t.name)).toEqual(['get'])
  })
})

describe('refused changes', () => {
  it.each<[string, object, object]>([
    ['a new Connector without key', without(linear, 'key'), { status: 'key-required' }],
    ['a plain http server', { ...crm, url: 'http://mcp.example.com' }, invalid('url')],
    ['a new server without url', without(crm, 'url'), invalid('url')],
    ['a url for a catalog Connector', { ...linear, url }, invalid('id')],
    ['a url for an existing server', { ...crm, id: 'env' }, invalid('id')],
    ['an id that is not one', { ...crm, id: 'My CRM' }, invalid('id')],
    ['an unknown channel', { ...linear, channels: ['C9'] }, invalid('channels')],
    [
      'an unknown tool',
      { ...linear, tools: [{ ...linear.tools[0], name: 'x' }] },
      invalid('tools'),
    ],
    ['a key with spaces', { ...linear, key: 'not a key' }, invalid('key')],
    ['the key inside the url', { ...crm, url: `${url}/${KEY}` }, invalid('key')],
    ['an unknown field', { ...linear, token: KEY }, invalid('change')],
  ])('%s, before asking the server', async (_, change, outcome) => {
    const { save, server, secrets, config } = setup({}, { stored: [env] })
    expect(await save(change)).toEqual(outcome)
    expect([server.requests, secrets.names]).toEqual([[], []])
    expect(await config.listConnectors()).toEqual([env])
  })
})

function invalid(field: string) {
  return { status: 'invalid', field }
}

describe('change log', () => {
  it('names who changed what, never a value', async () => {
    const { save, logs } = setup()
    await save(linear)
    await save({ ...without(linear, 'key'), channels: ['C1'] })
    expect(logs).toEqual([
      { actor: 'g-1', target: 'connector linear', fields: ['on', 'tools', 'channels', 'key'] },
      { actor: 'g-1', target: 'connector linear', fields: ['channels'] },
    ])
  })
})
