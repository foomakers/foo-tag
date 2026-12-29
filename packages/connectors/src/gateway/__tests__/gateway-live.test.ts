import type { ConnectorDefinition } from '@learnn/shared'
import { openSqliteStorage } from '@learnn/storage-sqlite'
import { describe, expect, it, onTestFinished } from 'vitest'
import { FakeMcpServer } from '../../test-utils/index.js'
import { ConnectorGateway } from '../gateway.js'
import { HttpMcpClient } from '../mcp-client.js'
import { KEY } from './harness.js'

const caller = { channelId: 'C1', threadTs: '1.1', userId: 'U1', turnId: 't1' }
const linear: ConnectorDefinition = {
  id: 'linear',
  preset: 'linear',
  keyRef: 'connector/linear:1',
  keyHint: 'alue',
  allowTools: ['ListIssues'],
  on: true,
  channels: ['C1'],
}

/** One gateway over a store the test changes, as the console does. */
async function setup() {
  const { ports, close } = openSqliteStorage()
  onTestFinished(() => close())
  const { config, connectors, integrity } = ports
  await config.putConnector(linear)
  await config.putBinding({ channelId: 'C2', allowlist: [], admins: [], connectors: ['linear'] })
  const server = new FakeMcpServer({
    tools: ['ListIssues', 'ListTeams', 'CreateIssue'].map(name => ({ name })),
  })
  const keys: Record<string, string> = {
    'connector/linear:1': KEY,
    'connector/linear:2': 'new-key',
  }
  const gateway = new ConnectorGateway({
    config,
    state: connectors.state,
    audit: connectors.audit,
    ledger: integrity,
    key: async ref => keys[ref],
    client: new HttpMcpClient({ fetch: server.fetch, timeoutMs: 50 }),
    logger: { warn: () => {} },
  })
  const offered = async (channel: string) => (await gateway.toolsFor(channel)).map(t => t.name)
  return { gateway, config, server, offered, state: connectors.state }
}

describe('settings saved in the console', () => {
  it('offers exactly the ticked tools in the chosen channels from the next turn', async () => {
    const { config, offered } = await setup()
    expect(await offered('C1')).toEqual(['linear__ListIssues'])
    await config.saveConnector({
      ...linear,
      allowTools: ['ListTeams'],
      enabledWrites: ['CreateIssue'],
      channels: ['C3'],
    })
    expect(await offered('C3')).toEqual(['linear__ListTeams', 'linear__CreateIssue'])
    expect(await offered('C1')).toEqual([])
  })

  it('the channels saved with it replace those of the bindings', async () => {
    const { offered } = await setup()
    expect(await offered('C2')).toEqual([])
  })

  it('a channel default narrows them, never widens them (#158)', async () => {
    const { config, offered } = await setup()
    await config.putChannelDefaults({ channelId: 'C1', connectors: [] })
    await config.putChannelDefaults({ channelId: 'C2', connectors: ['linear'] })
    expect([await offered('C1'), await offered('C2')]).toEqual([[], []])
    await config.putChannelDefaults({ channelId: 'C1', connectors: ['linear'] })
    expect(await offered('C1')).toEqual(['linear__ListIssues'])
  })

  it('asks the server again when an enabled write changes its endpoint', async () => {
    const { config, server, offered } = await setup()
    server.options.tools = [{ name: 'ListIssues' }]
    await offered('C1')
    server.options.tools = [{ name: 'ListIssues' }, { name: 'CreateIssue' }]
    await config.saveConnector({ ...linear, enabledWrites: ['CreateIssue'] })
    expect(await offered('C1')).toEqual(['linear__ListIssues', 'linear__CreateIssue'])
  })

  it('a Connector switched off offers nothing and refuses calls', async () => {
    const { config, gateway, server, offered } = await setup()
    await config.saveConnector({ ...linear, on: false })
    expect(await offered('C1')).toEqual([])
    expect(await gateway.enabledFor('C1')).toEqual([])
    expect((await gateway.call(caller, 'linear__ListIssues', {})).ok).toBe(false)
    expect(server.requests).toEqual([])
  })

  it('uses the replaced key from the next call', async () => {
    const { config, gateway, server } = await setup()
    await gateway.call(caller, 'linear__ListIssues', {})
    await config.saveConnector({ ...linear, keyRef: 'connector/linear:2' })
    await gateway.call(caller, 'linear__ListIssues', {})
    const sent = server.requests.filter(r => r.method === 'tools/call')
    expect(sent.map(r => r.headers.get('authorization'))).toEqual([
      `Bearer ${KEY}`,
      'Bearer new-key',
    ])
  })

  it('a refusal of the old key does not revoke a Connector whose key was just replaced', async () => {
    const { config, gateway, server, state } = await setup()
    server.options.override = {
      'tools/call': async () => {
        await config.saveConnector({ ...linear, keyRef: 'connector/linear:2' }, 'mcp:linear')
        return new Response('', { status: 401 })
      },
    }
    await gateway.call(caller, 'linear__ListIssues', {})
    expect(await state.isBlocked('mcp:linear')).toBe(false)
  })

  it('verifies a server without any ticked read', async () => {
    const { config, gateway } = await setup()
    await config.saveConnector({ ...linear, allowTools: [], enabledWrites: ['CreateIssue'] })
    expect(await gateway.enable('linear')).toEqual({ ok: true, tools: ['CreateIssue'] })
  })
})
