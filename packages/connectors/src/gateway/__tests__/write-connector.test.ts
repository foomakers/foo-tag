import type { ConnectorDefinition } from '@learnn/shared'
import { describe, expect, it } from 'vitest'
import { FakeMcpServer, textResult, type FakeMcpOptions } from '../../test-utils/index.js'
import { HttpMcpClient } from '../mcp-client.js'
import { gatewayWriteConnectors } from '../write-connector.js'
import { crm, KEY } from './harness.js'

const lookup = { tool: 'get', args: { items: [{ type: 'Item', id: '{ref}' }] } }
const definition: ConnectorDefinition = {
  ...crm,
  writeTools: [
    { name: 'create', lookup },
    { name: 'put', idempotent: true, lookup },
    { name: 'note' },
  ],
  enabledWrites: ['create', 'put'],
}

function setup(options: FakeMcpOptions = {}, more: Partial<ConnectorDefinition> = {}, key = KEY) {
  const server = new FakeMcpServer(options)
  const client = new HttpMcpClient({ fetch: server.fetch, timeoutMs: 50 })
  const connectorFor = gatewayWriteConnectors([{ ...definition, ...more }], () => key, client)
  return { server, connectorFor }
}
const http = (status: number): FakeMcpOptions => ({
  override: { 'tools/call': () => new Response(KEY, { status }) },
})

describe('gatewayWriteConnectors', () => {
  it('resolves the write tools of configured Connectors only', () => {
    const { connectorFor } = setup()
    expect(connectorFor('linear.create')?.operations).toEqual(['linear.create'])
    expect(connectorFor('linear.note')?.operations).toEqual(['linear.note'])
    for (const type of ['linear.get', 'linear.nope', 'other.create', 'issue.create', 'linear'])
      expect(connectorFor(type)).toBeUndefined()
  })

  it.each([
    ['linear.create', {}, true],
    ['linear.put', {}, false],
    ['linear.put', { enabledWrites: [] }, true],
  ])('%s with %j: keyless %s', (type, more, keyless) => {
    expect(setup({}, more).connectorFor(type)?.keyless).toBe(keyless)
  })

  it('never settles on its own', async () => {
    const { server, connectorFor } = setup()
    const req = { op: 'linear.put', input: {}, idempotencyKey: 'k' }
    expect(await connectorFor('linear.put')!.reconcile(req)).toEqual({ outcome: 'unresolved' })
    expect(server.requests).toEqual([])
  })
})

describe('verifyRef', () => {
  const verify = (options: FakeMcpOptions, type = 'linear.create', ref = 'A-7') => {
    const { server, connectorFor } = setup(options)
    return { server, result: connectorFor(type)!.verifyRef(type, ref) }
  }
  const page = '195de922-1179-449f-ab80-75a27c979105'

  it('reads the reference through the declared lookup tool', async () => {
    const { server, result } = verify({ onCall: () => textResult('{"id":"A-7"}') })
    expect(await result).toBe(true)
    expect(server.requests.at(-1)).toMatchObject({
      method: 'tools/call',
      params: { name: 'get', arguments: { items: [{ type: 'Item', id: 'A-7' }] } },
    })
  })

  it.each([
    ['a nested identifier', '{"entities":[{"id":"u-1","identifier":"A-7"}]}', 'A-7'],
    ['a numeric id', '{"id":7}', '7'],
    ['an id line', '<dashboard>\nid: 7\nname: Growth\n</dashboard>', '7'],
    ['a page URL', `{"url":"https://www.notion.so/Plan-${page.replaceAll('-', '')}"}`, page],
  ])('confirms %s', async (_, text, ref) => {
    expect(await verify({ onCall: () => textResult(text) }, 'linear.create', ref).result).toBe(true)
  })

  it.each([
    'Issue A-7 not found',
    'Not found, id: A-7',
    '{"message":"Issue A-7 not found"}',
    '{"error":"not found","id":"A-7"}',
    '{"entities":[{"id":"A-70","title":"A-7"}]}',
  ])('does not confirm on %s', async text => {
    expect(await verify({ onCall: () => textResult(text) }).result).toBe(false)
  })

  it.each<[string, FakeMcpOptions]>([
    ['an answer without it', { onCall: () => textResult('{"entities":[]}') }],
    ['a tool error', { onCall: () => ({ ...textResult('A-7 not found'), isError: true }) }],
    ['a failing server', http(500)],
  ])('does not confirm on %s', async (_, options) => {
    expect(await verify(options).result.catch(() => false)).toBe(false)
  })

  it('cannot confirm without a lookup tool, and asks nothing', async () => {
    const { server, result } = verify({}, 'linear.note')
    expect(await result).toBe(false)
    expect(server.requests).toEqual([])
    const { connectorFor } = setup()
    expect(connectorFor('linear.note')?.unverifiable).toBe(true)
    expect(connectorFor('linear.create')?.unverifiable).toBe(false)
  })
})

describe('execute', () => {
  const run = (options: FakeMcpOptions, type = 'linear.put', more = {}, key = KEY) => {
    const { server, connectorFor } = setup(options, more, key)
    const connector = connectorFor(type)!
    return { server, connector, result: connector.execute({ op: type, input: { a: 1 } }) }
  }

  it('sends the recorded input again', async () => {
    const { server, result } = run({})
    await result
    expect(server.requests.at(-1)?.params).toMatchObject({ name: 'put', arguments: { a: 1 } })
  })

  it.each<[string, FakeMcpOptions, 'failed' | 'uncertain']>([
    ['HTTP 422', http(422), 'failed'],
    ['a tool error', { onCall: () => ({ ...textResult('no'), isError: true }) }, 'failed'],
    ['HTTP 500', http(500), 'uncertain'],
    ['a timeout', { override: { 'tools/call': () => new Promise(() => {}) } }, 'uncertain'],
  ])('classifies %s, key-free', async (_, options, outcome) => {
    const { connector, result } = run(options)
    const error: unknown = await result.catch((e: unknown) => e)
    expect(error).toBeInstanceOf(Error)
    expect(connector.classifyError(error)).toBe(outcome)
    expect(String(error)).not.toContain(KEY)
  })

  it.each<[string, Partial<ConnectorDefinition>, string]>([
    ['the write is no longer enabled', { enabledWrites: [] }, KEY],
    ['the key is missing', {}, ''],
  ])('sends nothing when %s: provably failed', async (_, more, key) => {
    const { server, connector, result } = run({}, 'linear.put', more, key)
    const error: unknown = await result.catch((e: unknown) => e)
    expect(connector.classifyError(error)).toBe('failed')
    expect(server.requests).toEqual([])
  })
})
