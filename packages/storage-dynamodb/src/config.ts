import {
  agentItemSchema,
  channelBindingItemSchema,
  channelDefaultsSchema,
  providerSettingsItemSchema,
  subscriptionForSave,
  subscriptionSettingsSchema,
  connectorDefinitionSchema,
  githubAppSchema,
  StorageError,
  workspaceIdentitySchema,
  type AgentStore,
  type ConfigStore,
  type EnvironmentStore,
  type CloudEnvironmentStore,
  type MarketplaceStore,
  type SubscriptionStore,
} from '@learnn/shared'
import type { Item, Table } from './client.js'
import { availableOp } from './connectors.js'
import { cloudEnvironmentStore, environmentStore } from './environments.js'
import { P, subscriptionKey } from './keys.js'
import { marketplaceStore } from './marketplaces.js'
import { providerCapOp } from './session-budget.js'

export { seedFromConfig } from '@learnn/shared'

const WS = 'WORKSPACE#'
const CH = 'CHANNEL#'
const PROVIDERS = 'PROVIDERS'
const CN = 'CONNECTOR#'
const GITHUB_APP = 'GITHUB_APP'
const AGENT = 'AGENT#'

/** Put that leaves an item whose document holds `field`: the console saved it. */
const seed = (t: Table, sk: string, doc: object, field: string) =>
  t.put({ pk: P.config, sk, doc }, 'attribute_not_exists(#doc.#field)', {
    '#doc': 'doc',
    '#field': field,
  })

/** `doc` is null once removed: the console role cannot delete from this partition. */
const githubAppOf = (item: Item | undefined) =>
  item?.['doc'] ? githubAppSchema.parse(item['doc']) : undefined

type ChatConfig =
  | 'putWorkspace'
  | 'seedWorkspace'
  | 'getWorkspace'
  | 'putBinding'
  | 'addBinding'
  | 'getBinding'
  | 'listBindings'
  | 'putChannelDefaults'
  | 'getChannelDefaults'
  | 'listChannelDefaults'

const chatConfig = (t: Table): Pick<ConfigStore, ChatConfig> => ({
  putWorkspace: async identity => {
    const doc = workspaceIdentitySchema.parse(identity)
    await t.put({ pk: P.config, sk: WS + doc.client, doc })
  },
  seedWorkspace: async identity => {
    const doc = workspaceIdentitySchema.parse(identity)
    await seed(t, WS + doc.client, doc, 'access')
  },
  getWorkspace: async client => {
    const item = await t.get(P.config, WS + client)
    return item && workspaceIdentitySchema.parse(item['doc'])
  },
  putBinding: async binding => {
    const doc = channelBindingItemSchema.parse(binding)
    await t.put({ pk: P.config, sk: CH + doc.channelId, doc })
  },
  addBinding: async binding => {
    const doc = channelBindingItemSchema.parse(binding)
    return t.put({ pk: P.config, sk: CH + doc.channelId, doc }, 'attribute_not_exists(pk)')
  },
  getBinding: async channelId => {
    const item = await t.get(P.config, CH + channelId)
    return item && channelBindingItemSchema.parse(item['doc'])
  },
  listBindings: async () =>
    (await t.query(P.config, CH)).map(i => channelBindingItemSchema.parse(i['doc'])),
  putChannelDefaults: async defaults => {
    const doc = channelDefaultsSchema.parse(defaults)
    await t.put({ pk: P.channelDefaults, sk: doc.channelId, doc })
  },
  getChannelDefaults: async channelId => {
    const item = await t.get(P.channelDefaults, channelId)
    return item && channelDefaultsSchema.parse(item['doc'])
  },
  listChannelDefaults: async () =>
    (await t.query(P.channelDefaults)).map(i => channelDefaultsSchema.parse(i['doc'])),
})

const agentStore = (t: Table): AgentStore => ({
  getAgent: async id => {
    const item = await t.get(P.config, AGENT + id)
    return item && agentItemSchema.parse(item['doc'])
  },
  putAgent: async (next, expected) => {
    const doc = agentItemSchema.parse(next)
    const item = { pk: P.config, sk: AGENT + doc.id, doc }
    return expected === undefined
      ? t.put(item, 'attribute_not_exists(pk)')
      : t.put(
          item,
          '#doc = :expected',
          { '#doc': 'doc' },
          { ':expected': agentItemSchema.parse(expected) },
        )
  },
})

const subscriptionStore = (t: Table): SubscriptionStore => ({
  saveSubscription: async settings => {
    const sk = subscriptionKey(settings.id)
    // A rotation can leave pricedModels unchanged. Compare both on every conditional put.
    for (let attempt = 0; attempt < 8; attempt++) {
      const item = await t.get(P.config, sk)
      const doc = subscriptionForSave(settings, item?.['doc'])
      const previous = item?.['pricedModels'] as string[] | undefined
      const pricedModels = [...new Set([...(previous ?? []), ...(doc.on ? doc.models : [])])]
      const next = { pk: P.config, sk, doc, pricedModels }
      const saved = item
        ? await t.put(
            next,
            '#doc = :doc AND pricedModels = :previous',
            { '#doc': 'doc' },
            { ':doc': item['doc'], ':previous': previous },
          )
        : await t.put(next, 'attribute_not_exists(pk)')
      if (saved) return
    }
    throw new StorageError('subscription save kept conflicting', { transient: true })
  },
  getSubscription: async id => {
    const item = await t.get(P.config, subscriptionKey(id))
    return item && subscriptionSettingsSchema.parse(item['doc'])
  },
})

type AssistantConfig = Omit<
  ConfigStore,
  | ChatConfig
  | keyof EnvironmentStore
  | keyof CloudEnvironmentStore
  | keyof AgentStore
  | keyof MarketplaceStore
  | keyof SubscriptionStore
>

const assistantConfig = (t: Table): AssistantConfig => ({
  putProviderSettings: async settings => {
    const doc = providerSettingsItemSchema.parse(settings)
    await t.put({ pk: P.config, sk: PROVIDERS, doc })
  },
  seedProviderSettings: async settings => {
    await seed(t, PROVIDERS, providerSettingsItemSchema.parse(settings), 'access')
  },
  saveProvider: async (settings, { provider, capMicro }) => {
    const doc = providerSettingsItemSchema.parse(settings)
    await t.transact([
      { put: { pk: P.config, sk: PROVIDERS, doc } },
      providerCapOp(provider, capMicro),
    ])
  },
  getProviderSettings: async () => {
    const item = await t.get(P.config, PROVIDERS)
    return item && providerSettingsItemSchema.parse(item['doc'])
  },
  putConnector: async definition => {
    const doc = connectorDefinitionSchema.parse(definition)
    await t.put({ pk: P.config, sk: CN + doc.id, doc })
  },
  seedConnector: async definition => {
    const doc = connectorDefinitionSchema.parse(definition)
    await seed(t, CN + doc.id, doc, 'channels')
  },
  saveConnector: async (definition, available) => {
    const doc = connectorDefinitionSchema.parse(definition)
    await t.transact([
      { put: { pk: P.config, sk: CN + doc.id, doc } },
      ...(available ? [availableOp(available)] : []),
    ])
  },
  getConnector: async id => {
    const item = await t.get(P.config, CN + id)
    return item && connectorDefinitionSchema.parse(item['doc'])
  },
  listConnectors: async () =>
    (await t.query(P.config, CN)).map(i => connectorDefinitionSchema.parse(i['doc'])),
  getGitHubApp: async () => githubAppOf(await t.get(P.config, GITHUB_APP)),
  replaceGitHubApp: async app => {
    const doc = app ? githubAppSchema.parse(app) : null
    return githubAppOf(await t.replace({ pk: P.config, sk: GITHUB_APP, doc }))
  },
})

/**
 * Each document is one item (`doc` holds the JSON); `ConsistentRead` throughout.
 * Strict schemas run on write and on read, so no secret-looking field is ever stored.
 */
export const configStore = (t: Table): ConfigStore => ({
  ...chatConfig(t),
  ...assistantConfig(t),
  ...environmentStore(t),
  ...cloudEnvironmentStore(t),
  ...agentStore(t),
  ...marketplaceStore(t),
  ...subscriptionStore(t),
})
