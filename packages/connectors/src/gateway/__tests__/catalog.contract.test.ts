import { CONNECTOR_PRESETS, PRESET_WRITE_TOOLS } from '@learnn/shared'
import { describe, expect, it } from 'vitest'
import { CATALOG } from '../catalog.js'
import { HttpMcpClient } from '../mcp-client.js'

/**
 * Real endpoints, read-only (`initialize` + `tools/list`). Set `MCP_CONTRACT_<PRESET>_KEY` to a
 * test service key to verify an entry; without it the entry is skipped.
 */
describe.each(CONNECTOR_PRESETS)('catalog contract: %s', preset => {
  const key = process.env[`MCP_CONTRACT_${preset.toUpperCase()}_KEY`]

  it.skipIf(!key)('the server accepts a static key and has every listed read tool', async () => {
    const { url, headers, readTools } = CATALOG[preset]
    const client = new HttpMcpClient()
    const tools = await client.listTools({ url, key: key!, ...(headers && { headers }) })
    expect(tools.map(t => t.name)).toEqual(expect.arrayContaining([...readTools]))
  })

  it.skipIf(!key)('the server in write mode has every listed write tool', async () => {
    const { url, headers, write } = CATALOG[preset]
    const client = new HttpMcpClient()
    const tools = await client.listTools({
      url: write?.url ?? url,
      headers: write ? (write.headers ?? {}) : (headers ?? {}),
      key: key!,
    })
    expect(tools.map(t => t.name)).toEqual(
      expect.arrayContaining(PRESET_WRITE_TOOLS[preset].map(w => w.name)),
    )
  })
})
