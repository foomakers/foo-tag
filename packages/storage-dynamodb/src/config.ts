import {
  channelBindingItemSchema,
  channelDefaultsSchema,
  providerSettingsItemSchema,
  connectorDefinitionSchema,
  workspaceIdentitySchema,
  type ConfigStore,
} from '@learnn/shared'
import type { Table } from './client.js'
import { environmentStore } from './environments.js'
import { P } from './keys.js'

export { seedFromConfig } from '@learnn/shared'

const WS = 'WORKSPACE#'
const CH = 'CHANNEL#'
const PROVIDERS = 'PROVIDERS'
const CN = 'CONNECTOR#'

/**
 * Each document is one item (`doc` holds the JSON); `ConsistentRead` throughout.
 * Strict schemas run on write and on read, so no secret-looking field is ever stored.
 */
export const configStore = (t: Table): ConfigStore => ({
  ...environmentStore(t),
  putWorkspace: async identity => {
    const doc = workspaceIdentitySchema.parse(identity)
    await t.put({ pk: P.config, sk: WS + doc.client, doc })
  },
  getWorkspace: async client => {
    const item = await t.get(P.config, WS + client)
    return item && workspaceIdentitySchema.parse(item['doc'])
  },
  putBinding: async binding => {
    const doc = channelBindingItemSchema.parse(binding)
    await t.put({ pk: P.config, sk: CH + doc.channelId, doc })
  },
  getBinding: async channelId => {
    const item = await t.get(P.config, CH + channelId)
    return item && channelBindingItemSchema.parse(item['doc'])
  },
  listBindings: async () =>
    (await t.query(P.config, CH)).map(i => channelBindingItemSchema.parse(i['doc'])),
  putProviderSettings: async settings => {
    const doc = providerSettingsItemSchema.parse(settings)
    await t.put({ pk: P.config, sk: PROVIDERS, doc })
  },
  getProviderSettings: async () => {
    const item = await t.get(P.config, PROVIDERS)
    return item && providerSettingsItemSchema.parse(item['doc'])
  },
  putConnector: async definition => {
    const doc = connectorDefinitionSchema.parse(definition)
    await t.put({ pk: P.config, sk: CN + doc.id, doc })
  },
  getConnector: async id => {
    const item = await t.get(P.config, CN + id)
    return item && connectorDefinitionSchema.parse(item['doc'])
  },
  listConnectors: async () =>
    (await t.query(P.config, CN)).map(i => connectorDefinitionSchema.parse(i['doc'])),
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
