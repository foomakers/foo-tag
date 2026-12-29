import { ConnectorGateway, HttpMcpClient } from '@learnn/connectors'
import { FakeMcpServer, textResult, type FakeMcpOptions } from '@learnn/connectors/test-utils'
import type { ConnectorDefinition } from '@learnn/shared'
import { openSqliteStorage } from '@learnn/storage-sqlite'
import { onTestFinished } from 'vitest'
import type { RunRequester } from '../../sandbox-provider.js'
import { sandboxConnectors } from '../bridge.js'

export const KEY = 'sentinel-key-value'
export const requester: RunRequester = {
  teamId: 'T1',
  channelId: 'C1',
  threadTs: '100.1',
  userId: 'U1',
}
/** `get` reads; `create` is an enabled write; `archive` is a write the admin left off. */
export const crm: ConnectorDefinition = {
  id: 'crm',
  url: 'https://mcp.example.com/mcp',
  keyRef: 'CRM_KEY',
  readTools: ['get'],
  writeTools: [{ name: 'create' }, { name: 'archive' }],
  enabledWrites: ['create'],
}

const upstream = [
  { name: 'get', description: 'Get one', inputSchema: { type: 'object', required: ['id'] } },
  { name: 'create' },
  { name: 'archive' },
]

type Ports = ReturnType<typeof openSqliteStorage>['ports']

function gatewayOver(
  { config, connectors: { state, audit }, integrity }: Ports,
  server: FakeMcpServer,
  { key, events, logs }: { key: string; events: string[]; logs: unknown[] },
) {
  return new ConnectorGateway({
    ...{ config, state, audit },
    ledger: {
      planCall: async call => {
        events.push('planned')
        return integrity.planCall(call)
      },
      transitionOperation: (...move) => integrity.transitionOperation(...move),
    },
    key: () => {
      events.push('key')
      return key
    },
    client: new HttpMcpClient({
      timeoutMs: 50,
      fetch: (input, init) => {
        if (String(init?.body).includes('"tools/call"')) events.push('upstream')
        return server.fetch(input, init)
      },
    }),
    logger: { warn: (...entry) => void logs.push(entry) },
  })
}

/** The real gateway and stores; only the MCP server is a fake. Channel C1 has the Connector. */
export async function setup(options: FakeMcpOptions = {}, key = KEY) {
  const { ports, close } = openSqliteStorage()
  onTestFinished(() => close())
  await ports.config.putConnector(crm)
  const bind = (connectors: string[]) =>
    ports.config.putBinding({ channelId: 'C1', allowlist: [], admins: [], connectors })
  await bind(['crm'])
  const server = new FakeMcpServer({
    tools: upstream,
    onCall: () => textResult('Acme'),
    ...options,
  })
  /** Key reads, ledger steps and upstream calls, in order. */
  const events: string[] = []
  const logs: unknown[] = []
  const { integrity, connectors: store, collaboration } = ports
  const gateway = gatewayOver(ports, server, { key, events, logs })
  const threads = collaboration.threadSettings
  const connectors = sandboxConnectors({
    gateway,
    selected: async thread => (await threads.getThreadSettings(thread)).connectors,
    logger: { error: (...entry: unknown[]) => void logs.push(entry) },
  })
  const outcomes = async () => (await store.audit.list()).map(r => [r.tool, r.outcome])
  const revoke = (enabledWrites: string[], readTools = crm.readTools!) =>
    ports.config.putConnector({ ...crm, enabledWrites, readTools })
  /** Everything a call may write outside the sandbox. */
  const recorded = async () => JSON.stringify([await store.audit.list(), logs])
  return {
    ...{ connectors, gateway, server, events, logs, integrity, threads },
    ...{ audit: store.audit, bind, outcomes, revoke, recorded },
  }
}
