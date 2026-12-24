import { CONNECTOR_PRESETS, PRESET_WRITE_TOOLS } from '@learnn/shared'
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

describe.each(CONNECTOR_PRESETS)('catalog writes %s', preset => {
  const { readTools } = CATALOG[preset]
  const writes = PRESET_WRITE_TOOLS[preset]
  const names = writes.map(w => w.name)

  it('offers exactly the writes the admin enables', async () => {
    const definition = { id: 'linear', preset, keyRef: 'CRM_KEY', enabledWrites: names.slice(0, 1) }
    const upstream = { tools: [...readTools, ...names].map(name => ({ name })) }
    const { gateway } = await setup(upstream, { definition })
    expect((await gateway.toolsFor('C1')).map(t => t.name)).toEqual(
      [...readTools, ...names.slice(0, 1)].map(tool => `linear__${tool}`),
    )
  })

  it('lists no deletion and no tool that is also a read', () => {
    for (const name of names) {
      expect(name).toMatch(/^[A-Za-z0-9_-]{1,90}$/)
      expect(name).not.toMatch(/delete|archive|remove|trash|destroy/i)
      expect(readTools).not.toContain(name)
    }
  })

  it('looks a reference up with one of its read tools', () => {
    for (const { lookup } of writes.filter(w => w.lookup)) {
      expect(readTools).toContain(lookup!.tool)
      expect(JSON.stringify(lookup!.args)).toContain('"{ref}"')
    }
  })
})

const notionUpdate = () => {
  const name = 'notion-update-page'
  const preset = 'notion' as const
  const definition = { id: 'linear', preset, keyRef: 'CRM_KEY', enabledWrites: [name] }
  return setup({ tools: [{ name }] }, { definition })
}

describe('catalog', () => {
  it.each([
    ['linear', 'CreateIssue', 'https://mcp.linear.app/mcp'],
    ['github', 'issue_write', 'https://api.githubcopilot.com/mcp/'],
    ['notion', 'notion-create-pages', 'https://mcp.notion.com/mcp'],
    ['posthog', 'insight-update', 'https://mcp.posthog.com/mcp'],
  ] as const)('%s leaves the read-only mode once a write is enabled', async (preset, tool, url) => {
    const definition = { id: 'linear', preset, keyRef: 'CRM_KEY', enabledWrites: [tool] }
    const { gateway, server } = await setup({}, { definition })
    await gateway.toolsFor('C1')
    const { url: used, headers } = server.requests[0]!
    expect(used).toBe(url)
    expect([headers.get('x-mcp-readonly'), headers.get('x-posthog-read-only')]).toEqual([
      null,
      null,
    ])
    if (preset === 'posthog') expect(headers.get('x-posthog-mcp-mode')).toBe('tools')
  })

  it.each([true, 'true'])('refuses a Notion update that may delete pages (%j)', async flag => {
    const { gateway, server, audit, events } = await notionUpdate()
    const input = { page_id: 'p', command: 'replace_content', allow_deleting_content: flag }
    const result = await gateway.call(caller, 'linear__notion-update-page', input)
    expect(result).toEqual({
      ok: false,
      content: expect.stringContaining('allow_deleting_content'),
    })
    expect([server.calls, events]).toEqual([[], []])
    expect((await audit.list()).map(r => r.outcome)).toEqual(['rejected-grant'])
  })

  it.each([{}, { allow_deleting_content: false }])('sends a Notion update with %j', async more => {
    const { gateway, server } = await notionUpdate()
    const input = { page_id: 'p', command: 'replace_content', ...more }
    expect((await gateway.call(caller, 'linear__notion-update-page', input)).ok).toBe(true)
    expect(server.calls).toEqual(['notion-update-page'])
  })

  it('has no Stripe write: its one write tool also deletes', () => {
    expect(PRESET_WRITE_TOOLS.stripe).toEqual([])
  })

  it('marks idempotent only what the vendor documents as such', () => {
    const idempotent = Object.values(PRESET_WRITE_TOOLS)
      .flat()
      .filter(w => w.idempotent)
      .map(w => w.name)
    expect(idempotent).toEqual(['annotations-partial-update', 'dashboard-update', 'insight-update'])
  })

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
