import { describe, expect, it } from 'vitest'
import type { ConnectorDefinition } from '../connector-config.js'
import { seedFromConfig, type ChannelBindingItem, type WorkspaceIdentity } from './config.js'
import type { StorageFactory } from './index.js'

const fresh = async (factory: StorageFactory) => (await factory()).ports.config

const identity: WorkspaceIdentity = { client: 'slack', botUserId: 'U123', botName: 'tag' }
const binding: ChannelBindingItem = {
  channelId: 'C1',
  repo: 'org/repo',
  allowlist: ['U1'],
  admins: ['U2'],
  tracker: 'linear',
}
const connector: ConnectorDefinition = {
  id: 'linear',
  preset: 'linear',
  keyRef: 'LINEAR_MCP_KEY',
  allowTools: ['ListIssues'],
}
const custom: ConnectorDefinition = {
  id: 'crm',
  url: 'https://mcp.example.com/mcp',
  keyRef: 'CRM_KEY',
  readTools: ['get_account'],
}

export function describeConfigContract(factory: StorageFactory): void {
  describeConfigSecrets(factory)
  describeConnectorConfig(factory)
  describeConnectorWrites(factory)
  describe('config port', () => {
    it('reads a workspace identity back equal; unknown client is absent', async () => {
      const config = await fresh(factory)
      await config.putWorkspace(identity)
      expect(await config.getWorkspace('slack')).toEqual(identity)
      expect(await config.getWorkspace('telegram')).toBeUndefined()
    })

    it('reads a binding back equal and lists them by channel id', async () => {
      const config = await fresh(factory)
      await config.putBinding({ channelId: 'C2', repo: 'o/b', allowlist: [], admins: [] })
      await config.putBinding(binding)
      expect(await config.getBinding('C1')).toEqual(binding)
      expect(await config.getBinding('nope')).toBeUndefined()
      expect((await config.listBindings()).map(b => b.channelId)).toEqual(['C1', 'C2'])
    })

    it('replaces a bound channel with chat-only configuration without retaining the repo', async () => {
      const config = await fresh(factory)
      const chat = { channelId: 'C1', allowlist: ['U1'], admins: [] }
      await config.putBinding(binding)
      await config.putBinding(chat)
      expect(await config.getBinding('C1')).toStrictEqual(chat)
      expect(await config.listBindings()).toStrictEqual([chat])
    })

    it('re-putting the same document is idempotent; a change replaces it', async () => {
      const config = await fresh(factory)
      await config.putBinding(binding)
      await config.putBinding(binding)
      expect(await config.listBindings()).toEqual([binding])
      await config.putBinding({ ...binding, repo: 'org/other' })
      expect((await config.getBinding('C1'))?.repo).toBe('org/other')
    })
  })
}

function describeConfigSecrets(factory: StorageFactory): void {
  describe('config port secrets', () => {
    it.each(['token', 'secret', 'key', 'botToken', 'signingSecret'])(
      'rejects a %s field and writes nothing',
      async field => {
        const config = await fresh(factory)
        await expect(config.putBinding({ ...binding, [field]: 'x' } as never)).rejects.toThrow()
        await expect(config.putWorkspace({ ...identity, [field]: 'x' } as never)).rejects.toThrow()
        expect(await config.listBindings()).toEqual([])
        expect(await config.getWorkspace('slack')).toBeUndefined()
      },
    )

    it('seeding from AppConfig twice yields the same items and no secret', async () => {
      const config = await fresh(factory)
      const app = {
        slack: {
          botToken: 'xoxb-secret',
          appToken: 'a',
          signingSecret: 's',
          botUserId: 'U9',
          botName: 'bot',
        },
        channels: [{ channelId: 'C9', repo: 'o/r', allowlist: ['U1'], admins: [] }],
      } as never
      await seedFromConfig(config, app)
      const first = JSON.stringify([
        await config.getWorkspace('slack'),
        await config.listBindings(),
      ])
      await seedFromConfig(config, app)
      const second = JSON.stringify([
        await config.getWorkspace('slack'),
        await config.listBindings(),
      ])
      expect(second).toBe(first)
      expect(first).not.toMatch(/xoxb|secret|signingSecret/)
    })
  })
}

function describeConnectorConfig(factory: StorageFactory): void {
  describe('config port connectors', () => {
    it('reads definitions back equal, ordered by id; a change replaces one', async () => {
      const config = await fresh(factory)
      await config.putConnector(connector)
      await config.putConnector(custom)
      expect(await config.getConnector('linear')).toStrictEqual(connector)
      expect(await config.getConnector('nope')).toBeUndefined()
      expect(await config.listConnectors()).toStrictEqual([custom, connector])
      await config.putConnector({ ...connector, allowTools: [] })
      expect((await config.getConnector('linear'))?.allowTools).toEqual([])
    })

    it('keeps the Connectors a channel enables; re-putting without them disables all', async () => {
      const config = await fresh(factory)
      await config.putBinding({ ...binding, connectors: ['linear'] })
      expect(await config.getBinding('C1')).toStrictEqual({ ...binding, connectors: ['linear'] })
      await config.putBinding(binding)
      expect(await config.getBinding('C1')).toStrictEqual(binding)
    })

    it.each(['key', 'token', 'secret', 'apiKey'])(
      'rejects a definition with a %s field and writes nothing',
      async field => {
        const config = await fresh(factory)
        await expect(
          config.putConnector({ ...connector, [field]: 'sentinel' } as never),
        ).rejects.toThrow()
        expect(await config.listConnectors()).toEqual([])
      },
    )

    it('seeds definitions and channel enabling idempotently', async () => {
      const config = await fresh(factory)
      const app = {
        connectors: [connector, custom],
        channels: [{ channelId: 'C9', allowlist: [], admins: [], connectors: ['crm'] }],
      } as never
      await seedFromConfig(config, app)
      await seedFromConfig(config, app)
      expect(await config.listConnectors()).toStrictEqual([custom, connector])
      expect((await config.getBinding('C9'))?.connectors).toEqual(['crm'])
    })
  })
}

function describeConnectorWrites(factory: StorageFactory): void {
  describe('Connector writes', () => {
    it('reads the write lists back equal; enabling an unlisted write is rejected', async () => {
      const config = await fresh(factory)
      const lookup = { tool: 'get_account', args: { filter: { id: '{ref}' } } }
      const writable: ConnectorDefinition = {
        ...custom,
        writeTools: [
          { name: 'create_account', lookup },
          { name: 'set_owner', idempotent: true },
        ],
        enabledWrites: ['create_account'],
      }
      await config.putConnector(writable)
      expect(await config.getConnector('crm')).toStrictEqual(writable)
      await expect(
        config.putConnector({ ...writable, enabledWrites: ['drop_account'] }),
      ).rejects.toThrow()
      expect(await config.getConnector('crm')).toStrictEqual(writable)
    })
  })
}
