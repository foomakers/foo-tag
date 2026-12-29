import { describe, expect, it } from 'vitest'
import { loadConfig } from '../config.js'
import type { ConnectorDefinition } from '../connector-config.js'
import type { EnvironmentItem, EnvironmentSeed } from '../environment.js'
import type { Marketplace, MarketplacePlugin } from '../marketplace.js'
import {
  seedFromConfig,
  type ChannelBindingItem,
  type CloudEnvironment,
  type ConfigStore,
  type WorkspaceIdentity,
} from './config.js'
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
  describeSlackConnection(factory)
  describeProviderSettings(factory)
  describeSubscriptions(factory)
  describeSubscriptionTariffs(factory)
  describeSubscriptionChecks(factory)
  describeProviderSeed(factory)
  describeConnectorConfig(factory)
  describeChannelDefaults(factory)
  describeChannelRepositories(factory)
  describeConnectorWrites(factory)
  describeConsoleSaves(factory)
  describeConsoleSavesFailing(factory)
  describeEnvironments(factory)
  describeAgents(factory)
  describeConsoleLinks(factory)
  describeGitHubApp(factory)
  describeBindings(factory)
}

function describeBindings(factory: StorageFactory): void {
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

const agent = { id: 'claude-code', image: 'foo-claude-code:2.1.358', default: false } as const
const installing = { ...agent, state: 'installing', attemptId: 'first' } as const

function describeAgents(factory: StorageFactory): void {
  const active = { ...agent, state: 'active' } as const

  describe('config port agents (#169)', () => {
    it('seeds pi active and default from the first PI_IMAGE, preserving other agents', async () => {
      const config = await fresh(factory)
      const seed = (image: string) =>
        seedFromConfig(config, loadConfig({ DB_PATH: ':memory:', PI_IMAGE: image }))
      await seed('org/pi:1.4.0')
      const pi = { id: 'pi', state: 'active', image: 'org/pi:1.4.0', default: true }
      expect(await config.getAgent('pi')).toStrictEqual(pi)
      expect(await config.getAgent(agent.id)).toBeUndefined()
      await config.putAgent(installing, undefined)
      await seed('other/pi:1.4.0')
      expect(await config.getAgent('pi')).toStrictEqual(pi)
      expect(await config.getAgent(agent.id)).toStrictEqual(installing)
    })

    it('grants one of two concurrent first install claims', async () => {
      const config = await fresh(factory)
      const claims = [installing, { ...installing, attemptId: 'second' }]
      const wins = await Promise.all(claims.map(item => config.putAgent(item, undefined)))
      expect(wins.filter(Boolean)).toHaveLength(1)
      expect(await config.getAgent(agent.id)).toStrictEqual(claims[wins.indexOf(true)])
    })

    it('rejects stale build results during a retry and keeps the image when off', async () => {
      const config = await fresh(factory)
      const failed = { ...agent, state: 'failed', reason: 'version mismatch' } as const
      const retry = { ...installing, attemptId: 'retry' }
      const off = { ...agent, state: 'off' } as const
      expect(await config.putAgent(installing, undefined)).toBe(true)
      expect(await config.putAgent(failed, installing)).toBe(true)
      expect(await config.getAgent(agent.id)).toStrictEqual(failed)
      expect(await config.putAgent(retry, failed)).toBe(true)
      expect(await config.putAgent(active, installing)).toBe(false)
      expect(await config.getAgent(agent.id)).toStrictEqual(retry)
      expect(await config.putAgent(active, retry)).toBe(true)
      expect(await config.putAgent(failed, retry)).toBe(false)
      expect(await config.getAgent(agent.id)).toStrictEqual(active)
      expect(await config.putAgent(off, active)).toBe(true)
      expect(await config.getAgent(agent.id)).toStrictEqual(off)
    })
  })
  describeAgentGuards(factory)
}

function describeAgentGuards(factory: StorageFactory): void {
  it('config port agents (#169) rejects expiry of a lease the runner renewed', async () => {
    const config = await fresh(factory)
    const queued = { ...installing, lease: { phase: 'queued', expiresAt: 1000 } } as const
    const building = { ...installing, lease: { phase: 'building', expiresAt: 2000 } } as const
    const failed = { ...agent, state: 'failed', reason: 'Installation timed out' } as const
    expect(await config.putAgent(queued, undefined)).toBe(true)
    expect(await config.putAgent(building, queued)).toBe(true)
    expect(await config.putAgent(failed, queued)).toBe(false)
    expect(await config.getAgent(agent.id)).toStrictEqual(building)
  })

  it.each([
    { ...installing, id: 'managed-agents' },
    { ...installing, id: 'unknown' },
    { ...agent, state: 'unknown' },
    { ...agent, state: 'failed' },
    { ...installing, attemptId: '' },
    { ...installing, image: '--bad' },
    { ...installing, default: true },
    { ...installing, token: 'sentinel' },
  ])('config port agents (#169) rejects %j without writing', async bad => {
    const config = await fresh(factory)
    await expect(config.putAgent(bad as never, undefined)).rejects.toThrow()
    expect(await config.getAgent(agent.id)).toBeUndefined()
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

const connected: WorkspaceIdentity = {
  ...identity,
  access: { botTokenRef: 'slack/bot-token:2', signingSecretRef: 'slack/signing-secret:3' },
}

/** The Slack connection saved in the console (#174): kept across environment seeds. */
function describeSlackConnection(factory: StorageFactory): void {
  const app = {
    slack: { botToken: 'x', appToken: 'x', signingSecret: 'x', botUserId: 'UENV', botName: 'env' },
    channels: [],
  } as never

  describe('config port Slack connection', () => {
    it('reads the identity back with the references of its secrets', async () => {
      const config = await fresh(factory)
      await config.putWorkspace(connected)
      expect(await config.getWorkspace('slack')).toStrictEqual(connected)
    })

    it('the environment seed replaces what it seeded, never what the console saved', async () => {
      const config = await fresh(factory)
      await config.putWorkspace(identity)
      await seedFromConfig(config, app)
      expect((await config.getWorkspace('slack'))?.botUserId).toBe('UENV')
      await config.putWorkspace(connected)
      await seedFromConfig(config, app)
      expect(await config.getWorkspace('slack')).toStrictEqual(connected)
    })

    it.each([
      ['a value', { ...connected.access, botTokenRef: 'xoxb-secret' }],
      ['the reference of another key', { ...connected.access, botTokenRef: 'provider/openai:1' }],
      ['swapped references', { ...connected.access, botTokenRef: 'slack/signing-secret:1' }],
      ['one reference only', { botTokenRef: 'slack/bot-token:1' }],
      ['an extra field', { ...connected.access, botToken: 'xoxb-secret' }],
    ])('rejects %s and writes nothing', async (_, access) => {
      const config = await fresh(factory)
      await expect(config.putWorkspace({ ...identity, access } as never)).rejects.toThrow()
      expect(await config.getWorkspace('slack')).toBeUndefined()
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

const subscription = {
  id: 'opencode-go' as const,
  on: true,
  models: ['glm', 'kimi'],
  keyRef: 'provider/opencode-go:1',
  keyHint: 'abcd',
}

function describeSubscriptions(factory: StorageFactory): void {
  describe('config port subscriptions (#170)', () => {
    it('replaces the subscription by provider without changing API settings', async () => {
      const config = await fresh(factory)
      await config.putProviderSettings(settings)
      expect(await config.getSubscription(subscription.id)).toBeUndefined()
      await config.saveSubscription(subscription)
      expect(await config.getSubscription(subscription.id)).toStrictEqual(subscription)
      const off = {
        ...subscription,
        on: false,
        models: ['kimi'],
        keyRef: 'provider/opencode-go:2',
        keyHint: 'efgh',
      }
      await config.saveSubscription(off)
      expect(await config.getSubscription(subscription.id)).toStrictEqual(off)
      expect(await config.getProviderSettings()).toStrictEqual(settings)
    })

    it.each([
      ['another provider', { id: 'anthropic', keyRef: 'provider/anthropic:1' }],
      ['a non-boolean switch', { on: 'false' }],
      ['no models', { models: [] }],
      ['a blank model', { models: ['glm', '  '] }],
      ['a duplicate model', { models: ['glm', 'glm'] }],
      ['a missing reference', { keyRef: undefined }],
      ['a key as reference', { keyRef: 'sentinel-secret' }],
      ['another provider’s reference', { keyRef: 'provider/openai:1' }],
      ['an unversioned reference', { keyRef: 'provider/opencode-go' }],
      ['a malformed version', { keyRef: 'provider/opencode-go:sentinel-secret' }],
      ['a missing hint', { keyHint: undefined }],
      ['a short hint', { keyHint: 'abc' }],
      ['a key as hint', { keyHint: 'sentinel-secret' }],
      ['a key field', { key: 'sentinel-secret' }],
    ])('rejects %s and keeps the active subscription', async (_, invalid) => {
      const config = await fresh(factory)
      await config.saveSubscription(subscription)
      const save = config.saveSubscription({ ...subscription, on: false, ...invalid } as never)
      await expect(save).rejects.toThrow()
      await expect(save).rejects.not.toThrow('sentinel-secret')
      expect(await config.getSubscription(subscription.id)).toStrictEqual(subscription)
    })
  })
}

const paidTariff = { inputMicroPerToken: 2, outputMicroPerToken: 3 }

function describeSubscriptionTariffs(factory: StorageFactory): void {
  describe('subscription tariffs (#170)', () => {
    const provider = subscription.id
    const free = { inputMicroPerToken: 0, outputMicroPerToken: 0 }

    it('prices each activated model at zero only for OpenCode Go', async () => {
      const { config, session } = await store(factory)
      await session.setTariff('glm', paidTariff)
      await config.saveSubscription(subscription)
      expect(await session.getTariff('glm')).toEqual(paidTariff)
      expect(await session.getTariff('glm', 'openrouter')).toEqual(paidTariff)
      expect(await session.getTariff('kimi')).toBeUndefined()
      for (const model of subscription.models)
        expect(await session.getTariff(model, provider)).toEqual(free)
    })

    it('keeps in-flight prices when disabled and never prices a disabled or rejected addition', async () => {
      const { config, session } = await store(factory)
      await config.saveSubscription(subscription)
      const next = { ...subscription, models: ['other'] }
      await expect(config.saveSubscription({ ...next, keyHint: '' })).rejects.toThrow()
      expect(await config.getSubscription(provider)).toEqual(subscription)
      expect(await session.getTariff('other', provider)).toBeUndefined()
      await config.saveSubscription({ ...next, on: false })
      expect(await session.getTariff('other', provider)).toBeUndefined()
      expect(await session.getTariff('glm', provider)).toEqual(free)
    })
  })
}

function describeSubscriptionChecks(factory: StorageFactory): void {
  describe('subscription checks (#170)', () => {
    const provider = subscription.id
    const at = new Date('2026-12-21T10:00:00Z')
    const request = {
      runId: 'r1',
      jobId: 'j1',
      provider,
      model: 'glm',
      promptTokens: 10,
      maxOutputTokens: 1,
    }

    it('refuses a missing subscription price even when the model has a paid tariff', async () => {
      const { config, session } = await store(factory)
      await config.saveSubscription({ ...subscription, models: ['kimi'] })
      await session.setTariff('glm', paidTariff)
      expect(await session.checkBudget(request, at)).toMatchObject({
        allowed: false,
        binding: 'tariff',
      })
      expect(await session.getTariff('glm', provider)).toBeUndefined()
    })

    it('ignores exhausted limits only for the priced subscription', async () => {
      const { config, session } = await store(factory)
      await config.saveSubscription(subscription)
      await session.setTariff('glm', paidTariff)
      const keys = { run: 'r1', job: 'j1', day: '2026-12-21', month: '2026-12:opencode-go' }
      await session.addSpend(keys, 2)
      await session.setLimit('run', 0)
      await session.setLimit('job', 1)
      await session.setLimit('day', 1)
      await session.setProviderCap(provider, 1)
      expect(await session.checkBudget(request, at)).toEqual({ allowed: true, worstCase: 0 })
      expect(await session.activeBlocks(keys.day)).toEqual([])
      const api = { ...request, provider: 'openrouter', promptTokens: 0, maxOutputTokens: 0 }
      expect(await session.checkBudget(api, at)).toMatchObject({
        allowed: false,
        binding: 'run',
      })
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

function describeChannelRepositories(factory: StorageFactory): void {
  describe('config port channel repositories (#161)', () => {
    it('keep the allowed repositories and the optional default, an empty list included', async () => {
      const config = await fresh(factory)
      const repos = { channelId: 'C1', repos: ['org/api', 'org/web'], defaultRepo: 'org/web' }
      await config.putChannelDefaults(repos)
      expect(await config.getChannelDefaults('C1')).toStrictEqual(repos)
      await config.putChannelDefaults({ channelId: 'C1', repos: [] })
      expect(await config.getChannelDefaults('C1')).toStrictEqual({ channelId: 'C1', repos: [] })
    })

    it('the config seed leaves the saved repositories, and a legacy `repo` binding reads back', async () => {
      const config = await fresh(factory)
      await config.putChannelDefaults({ channelId: 'C1', repos: ['org/web'] })
      await seedFromConfig(config, { channels: [binding] } as never)
      expect(await config.getChannelDefaults('C1')).toStrictEqual({
        channelId: 'C1',
        repos: ['org/web'],
      })
      expect((await config.getBinding('C1'))?.repo).toBe('org/repo')
    })

    it.each([
      ['a default outside the allowed repositories', { repos: ['org/a'], defaultRepo: 'org/b' }],
      ['a default without repositories', { defaultRepo: 'org/b' }],
      ['a repository that is not owner/name', { repos: ['website'] }],
    ])('reject %s, writing nothing', async (_, extra) => {
      const config = await fresh(factory)
      await expect(config.putChannelDefaults({ channelId: 'C1', ...extra })).rejects.toThrow()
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

const withoutEffort: EnvironmentItem = {
  id: 'e1',
  name: 'Alpha',
  agent: 'pi',
  provider: 'anthropic',
  model: 'claude-x',
  setupScript: 'npm ci\nnpm run build',
  variables: [{ name: 'NODE_ENV', value: 'test' }],
}
const alpha: EnvironmentItem = {
  ...withoutEffort,
  effort: 'high',
  network: { level: 'allowlist', domains: ['github.com', '*.npmjs.org'] },
}
const beta: EnvironmentItem = { ...withoutEffort, id: 'e2', name: 'beta', agent: 'managed-agents' }

function describeEnvironments(factory: StorageFactory): void {
  describeEnvironmentItems(factory)
  describeEnvironmentNames(factory)
  describeOrgDefaultEnvironment(factory)
  describeEnvironmentRejects(factory)
  describeChannelEnvironment(factory)
  describeEnvironmentSeed(factory)
  describeEnvironmentSeedClaim(factory)
  describeCloudEnvironments(factory)
}

/** The Managed Agents environment that carries an environment's rules (#167). */
function describeCloudEnvironments(factory: StorageFactory): void {
  const applied: CloudEnvironment = {
    cloudId: 'env_1',
    network: { level: 'allowlist', domains: ['github.com'] },
  }

  describe('config port cloud environments (#167)', () => {
    it('are absent until put; a put replaces the whole item of one environment', async () => {
      const config = await fresh(factory)
      expect(await config.getCloudEnvironment('e1')).toBeUndefined()
      await config.putCloudEnvironment('e1', applied)
      await config.putCloudEnvironment('e2', { cloudId: 'env_2', network: { level: 'none' } })
      expect(await config.getCloudEnvironment('e1')).toStrictEqual(applied)
      const next: CloudEnvironment = { cloudId: 'env_3', network: { level: 'open' } }
      await config.putCloudEnvironment('e1', next)
      expect(await config.getCloudEnvironment('e1')).toStrictEqual(next)
      expect((await config.getCloudEnvironment('e2'))?.cloudId).toBe('env_2')
    })

    it('are not environments', async () => {
      const config = await fresh(factory)
      await config.putCloudEnvironment('e1', applied)
      expect(await config.listEnvironments()).toEqual([])
      expect(await config.getEnvironment('e1')).toBeUndefined()
      const seed = { environments: [alpha], orgDefault: 'e1', channels: [] }
      expect(await config.applyEnvironmentSeed(seed)).toBe(true)
      expect(await config.getCloudEnvironment('e1')).toStrictEqual(applied)
    })

    it.each([
      ['an empty id', { ...applied, cloudId: '' }],
      ['invalid rules', { ...applied, network: { level: 'allowlist', domains: ['10.0.0.1'] } }],
      ['no rules', { cloudId: 'env_1' }],
      ['an unknown field', { ...applied, apiKey: 'sentinel' }],
    ])('reject %s, writing nothing', async (_, bad) => {
      const config = await fresh(factory)
      await expect(config.putCloudEnvironment('e1', bad as never)).rejects.toThrow()
      expect(await config.getCloudEnvironment('e1')).toBeUndefined()
    })
  })
}

function describeEnvironmentItems(factory: StorageFactory): void {
  describe('config port environments (#162)', () => {
    it('are absent until put, then read back equal', async () => {
      const config = await fresh(factory)
      expect(await config.getEnvironment('e1')).toBeUndefined()
      expect(await config.listEnvironments()).toEqual([])
      expect(await config.getOrgDefaultEnvironment()).toBeUndefined()
      expect(await config.putEnvironment(alpha)).toBe(true)
      expect(await config.getEnvironment('e1')).toStrictEqual(alpha)
      expect(await config.getEnvironment('nope')).toBeUndefined()
      expect(await config.listEnvironments()).toStrictEqual([alpha])
      expect(await config.getOrgDefaultEnvironment()).toBeUndefined()
    })

    it('list by name ignoring case', async () => {
      const config = await fresh(factory)
      const names = { a: 'beta', d: 'Alpha', b: 'gamma', c: 'Delta' }
      for (const [id, name] of Object.entries(names))
        await config.putEnvironment({ ...alpha, id, name })
      const listed = await config.listEnvironments()
      expect(listed.map(e => e.name)).toEqual(['Alpha', 'beta', 'Delta', 'gamma'])
      expect(listed.map(e => e.id)).toEqual(['d', 'a', 'c', 'b'])
    })

    it('an edit replaces the whole item: an absent effort is cleared', async () => {
      const config = await fresh(factory)
      await config.putEnvironment(alpha)
      const next: EnvironmentItem = {
        ...withoutEffort,
        model: 'm2',
        setupScript: '',
        variables: [],
      }
      expect(await config.putEnvironment(next)).toBe(true)
      expect(await config.getEnvironment('e1')).toStrictEqual(next)
      expect(await config.listEnvironments()).toStrictEqual([next])
    })
  })
}

function describeEnvironmentNames(factory: StorageFactory): void {
  describe('config port environment names (#162)', () => {
    it('a rename frees the old name for another environment', async () => {
      const config = await fresh(factory)
      await config.putEnvironment(alpha)
      expect(await config.putEnvironment({ ...alpha, name: 'Omega' })).toBe(true)
      expect(await config.putEnvironment({ ...beta, name: 'Alpha' })).toBe(true)
      expect((await config.listEnvironments()).map(e => [e.id, e.name])).toEqual([
        ['e2', 'Alpha'],
        ['e1', 'Omega'],
      ])
    })

    it.each(['Alpha', 'ALPHA'])('an environment named Alpha can be saved as %s', async name => {
      const config = await fresh(factory)
      await config.putEnvironment(alpha)
      expect(await config.putEnvironment({ ...alpha, name, model: 'm2' })).toBe(true)
      expect(await config.listEnvironments()).toStrictEqual([{ ...alpha, name, model: 'm2' }])
      expect(await config.putEnvironment({ ...beta, name: 'alpha' })).toBe(false)
    })

    it.each(['Alpha', 'aLPHA', '  alpha '])('refuses the taken name "%s"', async name => {
      const config = await fresh(factory)
      await config.putEnvironment(alpha)
      await config.putEnvironment(beta)
      const before = await config.listEnvironments()
      expect(await config.putEnvironment({ ...beta, id: 'e3', name })).toBe(false)
      expect(await config.putEnvironment({ ...beta, name, model: 'm2' })).toBe(false)
      expect(await config.getEnvironment('e3')).toBeUndefined()
      expect(await config.listEnvironments()).toStrictEqual(before)
      // The refused rename did not free the name it had.
      expect(await config.putEnvironment({ ...alpha, id: 'e3', name: 'beta' })).toBe(false)
    })

    it('two concurrent creates with one name store one environment', async () => {
      const config = await fresh(factory)
      const twins = [alpha, { ...alpha, id: 'e2', name: 'alpha' }]
      const results = await Promise.allSettled(twins.map(e => config.putEnvironment(e)))
      const wins = results.map(r => (r.status === 'fulfilled' ? r.value : r.reason))
      expect([...wins].sort()).toEqual([false, true])
      expect(await config.listEnvironments()).toStrictEqual([twins[wins.indexOf(true)]])
    })
  })
}

function describeOrgDefaultEnvironment(factory: StorageFactory): void {
  describe('config port org default environment (#162)', () => {
    it('is one known environment; an unknown id leaves it', async () => {
      const config = await fresh(factory)
      expect(await config.setOrgDefaultEnvironment('nope')).toBe(false)
      expect(await config.getOrgDefaultEnvironment()).toBeUndefined()
      await config.putEnvironment(alpha)
      await config.putEnvironment(beta)
      expect(await config.setOrgDefaultEnvironment('e1')).toBe(true)
      expect(await config.setOrgDefaultEnvironment('nope')).toBe(false)
      expect(await config.getOrgDefaultEnvironment()).toBe('e1')
      expect(await config.setOrgDefaultEnvironment('e2')).toBe(true)
      expect(await config.getOrgDefaultEnvironment()).toBe('e2')
      expect(await config.listEnvironments()).toStrictEqual([alpha, beta])
    })

    it('survives an edit of the environment', async () => {
      const config = await fresh(factory)
      await config.putEnvironment(alpha)
      await config.setOrgDefaultEnvironment('e1')
      expect(await config.putEnvironment({ ...alpha, name: 'Omega', model: 'm2' })).toBe(true)
      expect(await config.getOrgDefaultEnvironment()).toBe('e1')
    })

    it('is untouched by the config seed, as the environments are', async () => {
      const config = await fresh(factory)
      await config.putEnvironment(alpha)
      await config.putEnvironment(beta)
      await config.setOrgDefaultEnvironment('e2')
      await seedFromConfig(config, {
        channels: [binding],
        providers: settings,
        connectors: [connector],
      } as never)
      expect(await config.listEnvironments()).toStrictEqual([alpha, beta])
      expect(await config.getOrgDefaultEnvironment()).toBe('e2')
    })
  })
}

function describeEnvironmentRejects(factory: StorageFactory): void {
  const many = Array.from({ length: 51 }, (_, i) => ({ name: `V${i}`, value: 'x' }))

  describe('config port environment rejects (#162)', () => {
    it.each([
      ['an apiKey field', { apiKey: 'sentinel' }],
      ['a token field', { token: 'sentinel' }],
      ['a script over the limit', { setupScript: 'x'.repeat(10_001) }],
      ['51 variables', { variables: many }],
      ['an invalid variable name', { variables: [{ name: '1-BAD', value: 'x' }] }],
    ])('%s, writing nothing', async (_, extra) => {
      const config = await fresh(factory)
      const bad = { ...alpha, name: 'Omega', ...extra } as never
      await expect(config.putEnvironment(bad)).rejects.toThrow()
      expect(await config.listEnvironments()).toEqual([])
      await config.putEnvironment(alpha)
      await expect(config.putEnvironment(bad)).rejects.toThrow()
      expect(await config.listEnvironments()).toStrictEqual([alpha])
      expect(await config.putEnvironment({ ...beta, name: 'Omega' })).toBe(true)
    })
  })
}

function describeChannelEnvironment(factory: StorageFactory): void {
  describe('config port channel default environment (#162)', () => {
    it('reads back equal; a put without it clears it', async () => {
      const config = await fresh(factory)
      const chosen = { channelId: 'C1', model: 'claude-x', environmentId: 'e1' }
      await config.putChannelDefaults(chosen)
      expect(await config.getChannelDefaults('C1')).toStrictEqual(chosen)
      expect(await config.listChannelDefaults()).toStrictEqual([chosen])
      const plain = { channelId: 'C1', model: 'claude-x' }
      await config.putChannelDefaults(plain)
      expect(await config.getChannelDefaults('C1')).toStrictEqual(plain)
    })

    it('rejects an empty id, writing nothing', async () => {
      const config = await fresh(factory)
      const chosen = { channelId: 'C1', environmentId: 'e1' }
      await config.putChannelDefaults(chosen)
      await expect(config.putChannelDefaults({ ...chosen, environmentId: '' })).rejects.toThrow()
      expect(await config.getChannelDefaults('C1')).toStrictEqual(chosen)
    })
  })
}

const seed: EnvironmentSeed = {
  environments: [alpha, beta],
  orgDefault: 'e1',
  channels: [
    { channelId: 'C1', environmentId: 'e2' },
    { channelId: 'C2', environmentId: 'e2' },
    { channelId: 'C3', environmentId: 'e2' },
  ],
}
const seeded = async (config: ConfigStore) => ({
  environments: await config.listEnvironments(),
  orgDefault: await config.getOrgDefaultEnvironment(),
  channels: await config.listChannelDefaults(),
})

function describeEnvironmentSeed(factory: StorageFactory): void {
  describe('config port environment seed (#162)', () => {
    it('fills an empty store, keeping what a channel already chose', async () => {
      const config = await fresh(factory)
      await config.putChannelDefaults({ channelId: 'C1', model: 'm1', connectors: [] })
      await config.putChannelDefaults({ channelId: 'C2', environmentId: 'e1' })
      expect(await config.applyEnvironmentSeed(seed)).toBe(true)
      expect(await seeded(config)).toStrictEqual({
        environments: [alpha, beta],
        orgDefault: 'e1',
        channels: [
          { channelId: 'C1', model: 'm1', connectors: [], environmentId: 'e2' },
          { channelId: 'C2', environmentId: 'e1' },
          { channelId: 'C3', environmentId: 'e2' },
        ],
      })
    })

    it('changes nothing the second time, edits included', async () => {
      const config = await fresh(factory)
      await config.applyEnvironmentSeed(seed)
      await config.putEnvironment({ ...alpha, name: 'Omega', model: 'm2' })
      await config.setOrgDefaultEnvironment('e2')
      await config.putChannelDefaults({ channelId: 'C1' })
      const before = await seeded(config)
      expect(await config.applyEnvironmentSeed(seed)).toBe(false)
      expect(await seeded(config)).toStrictEqual(before)
    })

    it('leaves a store that holds any environment', async () => {
      const config = await fresh(factory)
      const own = { ...alpha, id: 'own', name: 'Own' }
      await config.putEnvironment(own)
      expect(await config.applyEnvironmentSeed(seed)).toBe(false)
      expect(await seeded(config)).toStrictEqual({
        environments: [own],
        orgDefault: undefined,
        channels: [],
      })
    })
  })
}

function describeEnvironmentSeedClaim(factory: StorageFactory): void {
  describe('config port environment seed claim (#162)', () => {
    it('holds the seeded names', async () => {
      const config = await fresh(factory)
      await config.applyEnvironmentSeed(seed)
      expect(await config.putEnvironment({ ...alpha, id: 'e3', name: 'ALPHA' })).toBe(false)
      expect(await config.putEnvironment({ ...alpha, name: 'Omega' })).toBe(true)
      expect(await config.putEnvironment({ ...alpha, id: 'e3' })).toBe(true)
    })

    it('of concurrent seeds applies one', async () => {
      const config = await fresh(factory)
      const other = { ...seed, orgDefault: 'e2' }
      const results = await Promise.allSettled(
        [seed, other].map(s => config.applyEnvironmentSeed(s)),
      )
      const wins = results.map(r => r.status === 'fulfilled' && r.value)
      expect([...wins].sort()).toEqual([false, true])
      expect(await config.getOrgDefaultEnvironment()).toBe(wins[0] ? 'e1' : 'e2')
      expect(await config.listEnvironments()).toStrictEqual([alpha, beta])
    })

    it('rejects an item that fails the schema, writing nothing', async () => {
      const config = await fresh(factory)
      const bad = { ...seed, environments: [alpha, { ...beta, token: 'sentinel' }] } as never
      await expect(config.applyEnvironmentSeed(bad)).rejects.toThrow()
      expect(await seeded(config)).toEqual({
        environments: [],
        orgDefault: undefined,
        channels: [],
      })
    })
  })
}

const plugin: MarketplacePlugin = {
  name: 'release-notes',
  skills: [
    {
      name: 'notes',
      description: 'Writes release notes',
      dir: 'plugins/release-notes/skills/notes',
      tree: '1'.repeat(40),
      connectors: ['github'],
      levels: ['read'],
      managed: { skillId: 'skill_1', version: 'skver_1' },
    },
    {
      name: 'Loud',
      description: 'Refused by the Skills API',
      dir: 'plugins/release-notes/skills/loud',
      tree: '2'.repeat(40),
      connectors: [],
      levels: [],
      refused: 'HTTP 400',
    },
  ],
  errors: [{ skill: 'broken', reason: 'missing SKILL.md manifest' }],
}
const market: Marketplace = {
  repo: 'learnn-com/skills',
  commit: 'a'.repeat(40),
  revision: 1,
  plugins: [plugin, { name: 'elsewhere', skills: [], errors: [], unsupported: 'external-source' }],
}

export function describeMarketplaceContract(factory: StorageFactory): void {
  describeMarketplaces(factory)
  describeMarketplaceRejects(factory)
  describePluginEnablement(factory)
}

function describeMarketplaces(factory: StorageFactory): void {
  describe('config port marketplaces (#168)', () => {
    it('are absent until added, then read back equal, whatever the case of the name', async () => {
      const config = await fresh(factory)
      expect(await config.getMarketplace(market.repo)).toBeUndefined()
      expect(await config.listMarketplaces()).toEqual([])
      expect(await config.putMarketplace(market)).toBe(true)
      expect(await config.getMarketplace('Learnn-Com/Skills')).toStrictEqual(market)
      const other = { ...market, repo: 'acme/tools', plugins: [] }
      await config.putMarketplace(other)
      expect(await config.listMarketplaces()).toStrictEqual([other, market])
    })

    it('adding twice is refused: the first pin stays', async () => {
      const config = await fresh(factory)
      await config.putMarketplace(market)
      const again = { ...market, repo: 'Learnn-com/skills', commit: 'b'.repeat(40) }
      expect(await config.putMarketplace(again)).toBe(false)
      expect(await config.getMarketplace(market.repo)).toStrictEqual(market)
    })

    it('of concurrent pins over one revision a single one applies', async () => {
      const config = await fresh(factory)
      await config.putMarketplace(market)
      const pins = ['b', 'c', 'd'].map(c => ({ ...market, commit: c.repeat(40), revision: 2 }))
      const applied = await Promise.all(pins.map(pin => config.putMarketplace(pin)))
      expect(applied.filter(Boolean)).toHaveLength(1)
      const stored = await config.getMarketplace(market.repo)
      expect(stored).toStrictEqual(pins[applied.indexOf(true)])
      expect(await config.putMarketplace({ ...market, revision: 4 })).toBe(false)
    })

    it('a pin switches the plugins it drops off in the same write, or writes nothing', async () => {
      const config = await fresh(factory)
      const enabled = { repo: market.repo, plugin: plugin.name, scope: 'all' as const }
      await config.putMarketplace(market)
      await config.putPluginEnablement(enabled)
      expect(await config.putMarketplace({ ...market, plugins: [] }, [plugin.name])).toBe(false)
      expect(await config.listPluginEnablements()).toStrictEqual([enabled])
      const next = { ...market, revision: 2, plugins: [] }
      expect(await config.putMarketplace(next, [plugin.name])).toBe(true)
      expect(await config.listPluginEnablements()).toStrictEqual([{ ...enabled, scope: 'off' }])
    })
  })
}

function describeMarketplaceRejects(factory: StorageFactory): void {
  const [skill] = plugin.skills
  describe('config port marketplace rejects (#168)', () => {
    it.each([
      ['an unknown field', { ...market, token: 'ghs_secret' }],
      [
        'an unknown field in a skill',
        { plugins: [{ ...plugin, skills: [{ ...skill, key: 'x' }] }] },
      ],
      ['a branch as pin', { commit: 'main' }],
      ['a URL as repository', { repo: 'https://github.com/o/r' }],
      ['a repeated plugin', { plugins: [plugin, plugin] }],
      [
        'a skill directory outside the repository',
        { plugins: [{ ...plugin, skills: [{ ...skill, dir: '../x' }] }] },
      ],
    ])('rejects %s and writes nothing', async (_, bad) => {
      const config = await fresh(factory)
      await expect(config.putMarketplace({ ...market, ...bad } as never)).rejects.toThrow()
      expect(await config.listMarketplaces()).toEqual([])
    })
  })
}

function describePluginEnablement(factory: StorageFactory): void {
  const enabled = { repo: market.repo, plugin: plugin.name, scope: ['C1', 'C2'] }
  describe('config port plugin enablement (#168)', () => {
    it('keeps chosen channels, all, then off: never deleted', async () => {
      const config = await fresh(factory)
      expect(await config.listPluginEnablements()).toEqual([])
      for (const scope of [['C1', 'C2'], 'all' as const, 'off' as const]) {
        await config.putPluginEnablement({ ...enabled, scope })
        expect(await config.listPluginEnablements()).toStrictEqual([{ ...enabled, scope }])
      }
    })

    it.each([
      ['an unknown field', { token: 'x' }],
      ['an unknown scope', { scope: 'some' }],
      ['no channel', { scope: [] }],
    ])('rejects %s and writes nothing', async (_, bad) => {
      const config = await fresh(factory)
      await expect(config.putPluginEnablement({ ...enabled, ...bad } as never)).rejects.toThrow()
      expect(await config.listPluginEnablements()).toEqual([])
    })
  })
}
