import { describe, expect, it, onTestFinished } from 'vitest'
import type { FakeMcpOptions } from '../../test-utils/index.js'
import { CATALOG } from '../catalog.js'
import { caller, KEY, setup } from './harness.js'

const respond = (method: string, status: number): FakeMcpOptions => ({
  override: { [method]: () => new Response(KEY, { status }) },
})

describe('ConnectorGateway.enable', () => {
  it('verifies the server with the key and reports the tools it will offer', async () => {
    const { gateway, server, audit } = await setup()
    expect(await gateway.enable('linear')).toEqual({ ok: true, tools: ['get', 'list'] })
    expect(server.requests.map(r => r.method)).toEqual([
      'initialize',
      'notifications/initialized',
      'tools/list',
    ])
    expect(await audit.list()).toEqual([]) // Not a tool call.
  })

  it.each<[string, FakeMcpOptions, Record<string, string>, RegExp]>([
    ['the key is not set', {}, {}, /CRM_KEY is not set/],
    [
      'the server refuses the key',
      respond('initialize', 401),
      { CRM_KEY: KEY },
      /refused the key.*OAuth/,
    ],
    ['the server fails', respond('tools/list', 503), { CRM_KEY: KEY }, /HTTP 503/],
    [
      'no granted tool exists upstream',
      { tools: [{ name: 'renamed' }] },
      { CRM_KEY: KEY },
      /none of its read tools/,
    ],
  ])('fails with the reason when %s', async (_, options, keys, reason) => {
    const { gateway } = await setup(options, { keys })
    const result = await gateway.enable('linear')
    expect(result).toEqual({ ok: false, reason: expect.stringMatching(reason) })
    expect(JSON.stringify(result)).not.toContain(KEY)
  })

  it('fails for an unknown Connector', async () => {
    const { gateway } = await setup()
    expect(await gateway.enable('crm')).toMatchObject({ ok: false })
  })

  it('a refused key revokes the Connector; enabling with an accepted key restores it', async () => {
    const { gateway, server, state } = await setup(respond('initialize', 401))
    await gateway.enable('linear')
    expect(await state.isBlocked('mcp:linear')).toBe(true)
    server.options.override = {}
    expect((await gateway.enable('linear')).ok).toBe(true)
    expect(await state.isBlocked('mcp:linear')).toBe(false)
    expect((await gateway.call(caller, 'linear__get', {})).ok).toBe(true)
  })
})

describe('an OAuth-only preset', () => {
  const definition = { id: 'linear', preset: 'notion' as const, keyRef: 'CRM_KEY' }
  const upstream = { tools: [{ name: 'notion-search' }] }

  it('is refused with the reason and its key is never read', async () => {
    CATALOG.notion.oauthOnly = true
    onTestFinished(() => void delete CATALOG.notion.oauthOnly)
    const { gateway, server, keyReads } = await setup(upstream, { definition })
    expect(await gateway.enable('linear')).toEqual({
      ok: false,
      reason: expect.stringMatching(/only accepts OAuth/),
    })
    await gateway.toolsFor('C1')
    expect((await gateway.call(caller, 'linear__notion-search', {})).ok).toBe(false)
    expect([keyReads, server.requests]).toEqual([[], []])
  })

  it('is enabled with its key when not flagged', async () => {
    const { gateway, keyReads } = await setup(upstream, { definition })
    expect(await gateway.enable('linear')).toEqual({ ok: true, tools: ['notion-search'] })
    expect(keyReads).toEqual(['CRM_KEY'])
  })
})
