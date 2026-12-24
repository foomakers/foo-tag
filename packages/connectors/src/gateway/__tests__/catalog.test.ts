import { CONNECTOR_PRESETS } from '@learnn/shared'
import { describe, expect, it } from 'vitest'
import { CATALOG } from '../catalog.js'
import { caller, KEY, setup } from './harness.js'

/** A write each vendor's server really exposes. */
const WRITES = {
  linear: 'CreateIssue',
  github: 'issue_write',
  notion: 'notion-update-page',
  posthog: 'dashboard-delete',
  stripe: 'stripe_api_write',
} as const

describe.each(CONNECTOR_PRESETS)('catalog entry %s', preset => {
  const { url, readTools } = CATALOG[preset]
  const definition = { id: 'linear', preset, keyRef: 'CRM_KEY' }
  const upstream = { tools: [...readTools, WRITES[preset]].map(name => ({ name })) }

  it('offers exactly its read tools although the server also has writes', async () => {
    const { gateway, server } = await setup(upstream, { definition })
    expect((await gateway.toolsFor('C1')).map(t => t.name)).toEqual(
      readTools.map(tool => `linear__${tool}`),
    )
    expect(server.requests[0]?.url).toBe(url)
    expect(server.requests[0]?.headers.get('authorization')).toBe(`Bearer ${KEY}`)
  })

  it('refuses a write even when the admin allows it', async () => {
    const { gateway, server, audit, keyReads } = await setup(upstream, {
      definition: { ...definition, allowTools: [WRITES[preset]] },
    })
    expect(await gateway.toolsFor('C1')).toEqual([])
    keyReads.length = 0
    expect((await gateway.call(caller, `linear__${WRITES[preset]}`, {})).ok).toBe(false)
    expect(server.calls).toEqual([])
    expect(keyReads).toEqual([])
    expect((await audit.list()).map(r => r.outcome)).toEqual(['rejected-grant'])
  })
})

describe('catalog', () => {
  it('asks the vendor for its read-only mode where one is documented', async () => {
    const headersOf = async (preset: 'github' | 'posthog') => {
      const { gateway, server } = await setup(
        {},
        { definition: { id: 'linear', preset, keyRef: 'CRM_KEY' } },
      )
      await gateway.toolsFor('C1')
      return server.requests[0]!.headers
    }
    expect(CATALOG.linear.url).toBe('https://mcp.linear.app/mcp/readonly')
    expect((await headersOf('github')).get('x-mcp-readonly')).toBe('true')
    const posthog = await headersOf('posthog')
    expect(posthog.get('x-posthog-read-only')).toBe('true')
    expect(posthog.get('x-posthog-mcp-mode')).toBe('tools')
  })

  it('uses tool names the model can call', () => {
    for (const { readTools } of Object.values(CATALOG))
      for (const tool of readTools) expect(tool).toMatch(/^[A-Za-z0-9_-]{1,90}$/)
  })
})
