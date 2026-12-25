import type { ConnectorDefinition, IntegrityStore } from '@learnn/shared'
import { openSqliteStorage } from '@learnn/storage-sqlite'
import { onTestFinished } from 'vitest'
import { FakeMcpServer, type FakeMcpOptions } from '../../test-utils/index.js'
import { ConnectorGateway } from '../gateway.js'
import type { WriteLedger } from '../write.js'
import { HttpMcpClient } from '../mcp-client.js'

export const KEY = 'sentinel-key-value'
const at = new Date('2026-01-01T00:00:00.000Z')
const audited = { channelId: 'C1', threadTs: '100.1', userId: 'U1' }
export const caller = { ...audited, turnId: 'turn-1' }
export const crm: ConnectorDefinition = {
  id: 'linear', // Same id as the tracker connector: their availability must stay separate.
  url: 'https://mcp.example.com/mcp',
  keyRef: 'CRM_KEY',
  readTools: ['get', 'list', 'gone'],
}
/** `create` is enabled; `put` is enabled and idempotent; `archive` is listed only. */
export const writable: ConnectorDefinition = {
  ...crm,
  writeTools: [{ name: 'create' }, { name: 'put', idempotent: true }, { name: 'archive' }],
  enabledWrites: ['create', 'put'],
}
const other: ConnectorDefinition = { ...crm, id: 'other', keyRef: 'OTHER_KEY' }
const upstream = [
  { name: 'get', description: 'Get one', inputSchema: { type: 'object', required: ['id'] } },
  { name: 'list', description: 'List all' },
  { name: 'create', description: 'Create one' },
  { name: 'put', description: 'Replace one' },
  { name: 'archive', description: 'Archive one' },
]

/** The real ledger, noting each step in `events`. */
const spyLedger = (integrity: IntegrityStore, events: string[]): WriteLedger => ({
  planCall: async call => {
    const plan = await integrity.planCall(call)
    events.push(plan.planned ? 'planned' : `found ${plan.state}`)
    return plan
  },
  transitionOperation: (id, move, extras) => {
    events.push(move.to)
    return integrity.transitionOperation(id, move, extras)
  },
})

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
  const events: string[] = []
  const ledger = spyLedger(ports.integrity, events)
  const fetch: typeof globalThis.fetch = (input, init) => {
    if (String(init?.body).includes('"tools/call"')) events.push('upstream')
    return server.fetch(input, init)
  }
  const gateway = new ConnectorGateway({
    config: ports.config,
    state: ports.connectors.state,
    audit: ports.connectors.audit,
    ledger,
    key: ref => {
      keyReads.push(ref)
      return keys[ref]
    },
    client: new HttpMcpClient({ fetch, timeoutMs: 50 }),
    logger: { warn: (...entry: unknown[]) => void logs.push(entry) },
    now: () => at,
  })
  const { state, audit } = ports.connectors
  const setDefault = (connectors?: string[]) =>
    ports.config.putChannelDefaults({ channelId: 'C1', ...(connectors && { connectors }) })
  const { integrity } = ports
  const views = { state, audit, keyReads, logs, events, ledger, integrity }
  return { gateway, server, bind, setDefault, ...views }
}

export const record = (outcome: string, tool = 'get', connector = 'linear') => ({
  ...audited,
  connector,
  tool,
  outcome,
  at: at.toISOString(),
})
