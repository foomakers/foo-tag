import { describe, expect, it } from 'vitest'
import type { ConnectorDefinition } from '../connector-config.js'
import { seedFromConfig, type ChannelBindingItem, type WorkspaceIdentity } from './config.js'
import type { ProviderSettings } from '../provider-settings.js'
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

const settings: ProviderSettings = {
  models: [
    { id: 'claude-x', provider: 'anthropic', effort: true },
    { id: 'gpt-x', provider: 'openai', inputLimit: 100_000 },
  ],
  defaultModel: 'claude-x',
  defaultEffort: 'high',
}

export function describeConfigContract(factory: StorageFactory): void {
  describeConfigSecrets(factory)
  describeProviderSettings(factory)
  describeProviderSeed(factory)
  describeConnectorConfig(factory)
  describeChannelDefaults(factory)
  describeConnectorWrites(factory)
  describeConsoleSaves(factory)
  describeConsoleSavesFailing(factory)
  describeConsoleLinks(factory)
  describeGitHubApp(factory)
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

function describeConsoleLinks(factory: StorageFactory): void {
  const linked: ChannelBindingItem = { channelId: 'C1', name: 'release', allowlist: [], admins: [] }
  const seed = (config: Awaited<ReturnType<typeof fresh>>, ...channels: object[]) =>
    seedFromConfig(config, { channels } as never)

  describe('config port console links (#176)', () => {
    it('adds a named binding without a repository and reads it back equal', async () => {
      const config = await fresh(factory)
      expect(await config.addBinding(linked)).toBe(true)
      expect(await config.getBinding('C1')).toStrictEqual(linked)
    })

    it('adding is a conditional write: of parallel links one applies, the first one stays', async () => {
      const config = await fresh(factory)
      const names = ['a', 'b', 'c']
      const added = await Promise.all(names.map(name => config.addBinding({ ...linked, name })))
      expect(added.filter(Boolean)).toHaveLength(1)
      const stored = await config.getBinding('C1')
      expect(stored?.name).toBe(names[added.indexOf(true)])
      await expect(config.addBinding({ ...linked, token: 'x' } as never)).rejects.toThrow()
      expect(await config.listBindings()).toStrictEqual([stored])
    })

    it('a seed leaves the channels linked in the console', async () => {
      const config = await fresh(factory)
      await config.addBinding(linked)
      await seed(config, { channelId: 'C2', allowlist: [], admins: [] })
      await seed(config)
      expect((await config.listBindings()).map(b => b.channelId)).toEqual(['C1', 'C2'])
      expect(await config.getBinding('C1')).toStrictEqual(linked)
    })

    it('a seed that declares a linked channel keeps its name', async () => {
      const config = await fresh(factory)
      await config.addBinding(linked)
      const declared = { channelId: 'C1', repo: 'o/r', allowlist: ['U1'], admins: [] }
      await seed(config, declared)
      await seed(config, declared)
      expect(await config.getBinding('C1')).toStrictEqual({ ...declared, name: 'release' })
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

function describeProviderSettings(factory: StorageFactory): void {
  describe('config port provider settings', () => {
    it('is absent until put, then reads back equal', async () => {
      const config = await fresh(factory)
      expect(await config.getProviderSettings()).toBeUndefined()
      await config.putProviderSettings(settings)
      expect(await config.getProviderSettings()).toEqual(settings)
    })

    it('a second put replaces the whole item', async () => {
      const config = await fresh(factory)
      await config.putProviderSettings(settings)
      const next: ProviderSettings = {
        models: [{ id: 'm2', provider: 'anthropic' }],
        defaultModel: 'm2',
      }
      await config.putProviderSettings(next)
      expect(await config.getProviderSettings()).toStrictEqual(next)
    })

    it.each([
      ['top level', { ...settings, apiKey: 'sk-secret' }],
      ['in a model', { ...settings, models: [{ ...settings.models[0], apiKey: 'sk-secret' }] }],
    ])('rejects an apiKey %s and writes nothing', async (_where, item) => {
      const config = await fresh(factory)
      await expect(config.putProviderSettings(item as never)).rejects.toThrow()
      expect(await config.getProviderSettings()).toBeUndefined()
      await config.putProviderSettings(settings)
      await expect(config.putProviderSettings(item as never)).rejects.toThrow()
      expect(await config.getProviderSettings()).toEqual(settings)
    })
  })
}

function describeProviderSeed(factory: StorageFactory): void {
  describe('config port provider seed', () => {
    it('seeds config.providers, overwrites an earlier value, stores no provider key', async () => {
      const config = await fresh(factory)
      const app = {
        channels: [],
        openai: { apiKey: 'sk-openai-secret' },
        openrouter: { apiKey: 'sk-or-secret' },
        anthropic: { apiKey: 'sk-ant-secret' },
        providers: settings,
      } as never
      await config.putProviderSettings({
        models: [{ id: 'old', provider: 'anthropic' }],
        defaultModel: 'old',
      })
      await seedFromConfig(config, app)
      expect(await config.getProviderSettings()).toEqual(settings)
      expect(JSON.stringify(await config.getProviderSettings())).not.toMatch(/secret|apiKey/)
    })

    it('seeding without config.providers leaves the stored item', async () => {
      const config = await fresh(factory)
      await config.putProviderSettings(settings)
      await seedFromConfig(config, { channels: [] } as never)
      expect(await config.getProviderSettings()).toEqual(settings)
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

function describeChannelDefaults(factory: StorageFactory): void {
  const full = { channelId: 'C1', model: 'claude-x', effort: 'high' as const, connectors: ['crm'] }

  describe('config port channel defaults (#158)', () => {
    it('are absent until put, then read back equal and list by channel id', async () => {
      const config = await fresh(factory)
      expect(await config.getChannelDefaults('C1')).toBeUndefined()
      expect(await config.listChannelDefaults()).toEqual([])
      const other = { channelId: '-1001', effort: 'low' as const }
      await config.putChannelDefaults(full)
      await config.putChannelDefaults(other)
      expect(await config.getChannelDefaults('C1')).toStrictEqual(full)
      expect(await config.listChannelDefaults()).toStrictEqual([other, full])
      expect(await config.listBindings()).toEqual([])
    })

    it('a put replaces the whole item: an absent field is cleared, an empty list is kept', async () => {
      const config = await fresh(factory)
      await config.putChannelDefaults(full)
      await config.putChannelDefaults({ channelId: 'C1', connectors: [] })
      expect(await config.getChannelDefaults('C1')).toStrictEqual({
        channelId: 'C1',
        connectors: [],
      })
      await config.putChannelDefaults({ channelId: 'C1' })
      expect(await config.getChannelDefaults('C1')).toStrictEqual({ channelId: 'C1' })
    })

    it('are untouched by the config seed', async () => {
      const config = await fresh(factory)
      await config.putChannelDefaults(full)
      await seedFromConfig(config, {
        channels: [{ ...binding, connectors: ['linear'] }],
        providers: settings,
        connectors: [connector],
      } as never)
      expect(await config.listChannelDefaults()).toStrictEqual([full])
    })

    it.each([
      ['an unknown field', { token: 'xoxb-secret' }],
      ['an unknown effort', { effort: 'max' }],
      ['an empty model', { model: '' }],
    ])('reject %s, writing nothing', async (_, extra) => {
      const config = await fresh(factory)
      await expect(config.putChannelDefaults({ ...full, ...extra } as never)).rejects.toThrow()
      expect(await config.getChannelDefaults('C1')).toBeUndefined()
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

const saved: ProviderSettings = {
  ...settings,
  access: { openai: { on: true, keyRef: 'provider/openai:2', keyHint: '7f2a' } },
}
const managed: ConnectorDefinition = {
  ...connector,
  keyRef: 'connector/linear:1',
  keyHint: 'a001',
  on: true,
  channels: ['C1'],
}
const store = async (factory: StorageFactory) => (await factory()).ports

/** Settings saved in the console (#157): one write per save, kept across environment seeds. */
function describeConsoleSaves(factory: StorageFactory): void {
  describe('config port console saves', () => {
    it('saves provider settings with the key reference and hint, and the cap', async () => {
      const { config, session } = await store(factory)
      await config.saveProvider(saved, { provider: 'openai', capMicro: 150_000_000 })
      expect(await config.getProviderSettings()).toStrictEqual(saved)
      expect(await session.getProviderCaps()).toEqual({ openai: 150_000_000 })
      await config.saveProvider(saved, { provider: 'openai', capMicro: undefined })
      expect(await session.getProviderCaps()).toEqual({})
    })

    it('saves a Connector and makes it available when asked', async () => {
      const { config, connectors } = await store(factory)
      await connectors.state.markUnavailable('mcp:linear', 'revoked')
      await config.saveConnector(managed)
      expect(await config.getConnector('linear')).toStrictEqual(managed)
      expect(await connectors.state.isBlocked('mcp:linear')).toBe(true)
      await config.saveConnector(managed, 'mcp:linear')
      const { status, reason } = await connectors.state.get('mcp:linear')
      expect([status, reason]).toEqual(['available', undefined])
    })

    it('keeps what the console saved when the environment seeds again', async () => {
      const { config } = await store(factory)
      const app = { channels: [], providers: settings, connectors: [connector, custom] } as never
      await seedFromConfig(config, app)
      expect(await config.getProviderSettings()).toEqual(settings)
      await config.saveProvider(saved, { provider: 'openai', capMicro: undefined })
      await config.saveConnector(managed)
      await seedFromConfig(config, app)
      expect(await config.getProviderSettings()).toEqual(saved)
      expect(await config.listConnectors()).toEqual([custom, managed])
    })
  })
}

function describeConsoleSavesFailing(factory: StorageFactory): void {
  describe('config port refused console saves', () => {
    const openai = { on: true, keyRef: 'provider/openai:2', keyHint: '7f2a' }

    it.each([
      ['a key as reference', { ...openai, keyRef: 'sk-secret-12345678' }],
      ['a whole key as hint', { ...openai, keyHint: 'sk-secret-12345678' }],
      ['a key field', { ...openai, key: 'sk-secret-12345678' }],
      ['another owner’s reference', { ...openai, keyRef: 'provider/anthropic:1' }],
      ['a reference without hint', { on: true, keyRef: 'provider/openai:2' }],
    ])('rejects provider access with %s and writes nothing', async (_, access) => {
      const { config, session } = await store(factory)
      await config.saveProvider(saved, { provider: 'openai', capMicro: 1 })
      const bad = { ...saved, access: { openai: access } } as never
      await expect(config.saveProvider(bad, { provider: 'openai', capMicro: 2 })).rejects.toThrow()
      expect(await config.getProviderSettings()).toStrictEqual(saved)
      expect(await session.getProviderCaps()).toEqual({ openai: 1 })
    })

    it('writes neither settings nor cap when the cap is not valid', async () => {
      const { config, session } = await store(factory)
      const cap = { provider: 'openai', capMicro: 1.5 } as const
      await expect(config.saveProvider(saved, cap)).rejects.toThrow()
      expect(await config.getProviderSettings()).toBeUndefined()
      expect(await session.getProviderCaps()).toEqual({})
    })

    it('leaves a Connector as it was when its definition is not valid', async () => {
      const { config, connectors } = await store(factory)
      await connectors.state.markUnavailable('mcp:linear', 'revoked')
      const bad = { ...managed, keyHint: 'sk-secret-12345678' }
      await expect(config.saveConnector(bad, 'mcp:linear')).rejects.toThrow()
      expect(await config.getConnector('linear')).toBeUndefined()
      expect(await connectors.state.isBlocked('mcp:linear')).toBe(true)
    })
  })
}

function describeGitHubApp(factory: StorageFactory): void {
  describe('config port GitHub App (#177)', () => {
    const first = { appId: '81042', keyRef: 'github-app/a1:1' }
    const second = { appId: '81042', keyRef: 'github-app/b2:1' }

    it('returns the credentials each write replaced, and removes them', async () => {
      const { config } = await store(factory)
      expect(await config.getGitHubApp()).toBeUndefined()
      expect(await config.replaceGitHubApp(first)).toBeUndefined()
      expect(await config.getGitHubApp()).toStrictEqual(first)
      expect(await config.replaceGitHubApp(second)).toStrictEqual(first)
      expect(await config.replaceGitHubApp(undefined)).toStrictEqual(second)
      expect(await config.getGitHubApp()).toBeUndefined()
      expect(await config.replaceGitHubApp(undefined)).toBeUndefined()
      expect(await config.replaceGitHubApp(first)).toBeUndefined()
    })

    it('hands each replaced reference to exactly one of many concurrent writers', async () => {
      const { config } = await store(factory)
      const refs = Array.from({ length: 8 }, (_, i) => `github-app/k${i}:1`)
      const replaced = await Promise.all(
        refs.map(keyRef => config.replaceGitHubApp({ appId: '81042', keyRef })),
      )
      const last = await config.getGitHubApp()
      expect([...replaced.map(r => r?.keyRef), last?.keyRef].filter(Boolean).sort()).toEqual(refs)
    })

    it.each([
      ['a key field', { ...first, privateKey: 'secret' }],
      ['a key as reference', { ...first, keyRef: '-----BEGIN PRIVATE KEY-----' }],
      ['the reference of another owner', { ...first, keyRef: 'provider/openai:1' }],
      ['an App ID that is not a number', { ...first, appId: 'my-app' }],
    ])('rejects %s and writes nothing', async (_, bad) => {
      const { config } = await store(factory)
      await config.replaceGitHubApp(first)
      await expect(config.replaceGitHubApp(bad)).rejects.toThrow()
      expect(await config.getGitHubApp()).toStrictEqual(first)
    })

    it('stays when the environment seeds again', async () => {
      const { config } = await store(factory)
      await config.replaceGitHubApp(first)
      await seedFromConfig(config, { channels: [], github: {} } as never)
      expect(await config.getGitHubApp()).toStrictEqual(first)
    })
  })
}
