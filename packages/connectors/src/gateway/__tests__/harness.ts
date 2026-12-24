import type { ConnectorDefinition } from '@learnn/shared'
import { openSqliteStorage } from '@learnn/storage-sqlite'
import { onTestFinished } from 'vitest'
import { FakeMcpServer, type FakeMcpOptions } from '../../test-utils/index.js'
import { ConnectorGateway } from '../gateway.js'
import { HttpMcpClient } from '../mcp-client.js'

export const KEY = 'sentinel-key-value'
const at = new Date('2026-01-01T00:00:00.000Z')
export const caller = { channelId: 'C1', threadTs: '100.1', userId: 'U1' }
export const crm: ConnectorDefinition = {
  id: 'linear', // Same id as the tracker connector: their availability must stay separate.
  url: 'https://mcp.example.com/mcp',
  keyRef: 'CRM_KEY',
  readTools: ['get', 'list', 'gone'],
}
const other: ConnectorDefinition = { ...crm, id: 'other', keyRef: 'OTHER_KEY' }
const upstream = [
  { name: 'get', description: 'Get one', inputSchema: { type: 'object', required: ['id'] } },
  { name: 'list', description: 'List all' },
  { name: 'create', description: 'Create one' },
]

/** Channel C1 enables `linear`, C2 enables `other`; the upstream has a write and lacks `gone`. */
export async function setup(
  options: FakeMcpOptions = {},
  { definition = crm, keys = { CRM_KEY: KEY, OTHER_KEY: KEY } as Record<string, string> } = {},
) {
  const { ports, close } = openSqliteStorage()
  onTestFinished(() => close())
  await ports.config.putConnector(definition)
  await ports.config.putConnector(other)
  const bind = (channelId: string, connectors?: string[]) =>
    ports.config.putBinding({
      channelId,
      allowlist: [],
      admins: [],
      ...(connectors && { connectors }),
    })
  await bind('C1', ['linear'])
  await bind('C2', ['other'])
  const server = new FakeMcpServer({ tools: upstream, ...options })
  const keyReads: string[] = []
  const logs: unknown[] = []
  const gateway = new ConnectorGateway({
    config: ports.config,
    state: ports.connectors.state,
    audit: ports.connectors.audit,
    key: ref => {
      keyReads.push(ref)
      return keys[ref]
    },
    client: new HttpMcpClient({ fetch: server.fetch, timeoutMs: 50 }),
    logger: { warn: (...entry: unknown[]) => void logs.push(entry) },
    now: () => at,
  })
  const { state, audit } = ports.connectors
  const setDefault = (connectors?: string[]) =>
    ports.config.putChannelDefaults({ channelId: 'C1', ...(connectors && { connectors }) })
  return { gateway, server, state, audit, keyReads, logs, bind, setDefault }
}

export const record = (outcome: string, tool = 'get', connector = 'linear') => ({
  ...caller,
  connector,
  tool,
  outcome,
  at: at.toISOString(),
})
