import {
  cloudEnvironmentSchema,
  agentItemSchema,
  channelBindingItemSchema,
  channelDefaultsSchema,
  providerSettingsItemSchema,
  subscriptionForSave,
  subscriptionSettingsSchema,
  connectorDefinitionSchema,
  githubAppSchema,
  environmentItemSchema,
  environmentNameKey,
  marketplaceKey,
  marketplaceSchema,
  pluginEnablementSchema,
  pluginKey,
  sortEnvironments,
  workspaceIdentitySchema,
  type AgentStore,
  type ChannelDefaults,
  type ConfigStore,
  type EnvironmentSeed,
  type EnvironmentStore,
  type CloudEnvironmentStore,
  type MarketplaceStore,
  type PluginEnablement,
  type SubscriptionStore,
} from '@learnn/shared'
import { writeAvailable } from './connectors.js'
import type { Db } from './open.js'
import { writeProviderCap } from './session-caps.js'

/** Additive: one JSON document per (kind, id); strict schemas keep secrets out. */
export const CONFIG_MIGRATIONS: readonly string[] = [
  `CREATE TABLE IF NOT EXISTS config_items (
     kind TEXT NOT NULL,
     id TEXT NOT NULL,
     json TEXT NOT NULL,
     PRIMARY KEY (kind, id)
   )`,
]

const upsert = (db: Db, kind: string, id: string, doc: unknown): void => {
  db.prepare(
    `INSERT INTO config_items (kind, id, json) VALUES (?, ?, ?)
     ON CONFLICT(kind, id) DO UPDATE SET json = excluded.json`,
  ).run(kind, id, JSON.stringify(doc))
}

/** The field that marks an item as saved in the console. */
const SAVED = { workspace: '$.access', providers: '$.access', connector: '$.channels' } as const

/** Upsert that leaves an item saved in the console. */
const seed = (db: Db, kind: keyof typeof SAVED, id: string, doc: unknown): void => {
  db.prepare(
    `INSERT INTO config_items (kind, id, json) VALUES (?, ?, ?)
     ON CONFLICT(kind, id) DO UPDATE SET json = excluded.json
     WHERE json_type(config_items.json, ?) IS NULL`,
  ).run(kind, id, JSON.stringify(doc), SAVED[kind])
}

const read = (db: Db, kind: string, id: string): unknown => {
  const r = db.prepare(`SELECT json FROM config_items WHERE kind = ? AND id = ?`).get(kind, id) as
    | { json: string }
    | undefined
  return r && JSON.parse(r.json)
}

const list = (db: Db, kind: string): unknown[] =>
  (
    db.prepare(`SELECT json FROM config_items WHERE kind = ? ORDER BY id`).all(kind) as {
      json: string
    }[]
  ).map(r => JSON.parse(r.json))

/** `null` once removed. */
const readGitHubApp = (db: Db) => {
  const doc = read(db, 'github-app', 'default')
  return doc ? githubAppSchema.parse(doc) : undefined
}

const environments = (db: Db) => list(db, 'environment').map(d => environmentItemSchema.parse(d))

/** What the channel already chose wins. */
const seedChannel = (db: Db, channel: EnvironmentSeed['channels'][number]): void => {
  const current = read(db, 'channel-defaults', channel.channelId) as ChannelDefaults | undefined
  const doc = channelDefaultsSchema.parse({ ...channel, ...current })
  upsert(db, 'channel-defaults', doc.channelId, doc)
}

const environmentStore = (db: Db): EnvironmentStore => ({
  putEnvironment: async environment => {
    const doc = environmentItemSchema.parse(environment)
    const key = environmentNameKey(doc.name)
    return db
      .transaction(() => {
        if (environments(db).some(e => e.id !== doc.id && environmentNameKey(e.name) === key))
          return false
        upsert(db, 'environment', doc.id, doc)
        return true
      })
      .immediate()
  },
  getEnvironment: async id => {
    const doc = read(db, 'environment', id)
    return doc === undefined ? undefined : environmentItemSchema.parse(doc)
  },
  listEnvironments: async () => sortEnvironments(environments(db)),
  setOrgDefaultEnvironment: async id => {
    if (read(db, 'environment', id) === undefined) return false
    upsert(db, 'environment-default', 'org', id)
    return true
  },
  getOrgDefaultEnvironment: async () =>
    read(db, 'environment-default', 'org') as string | undefined,
  applyEnvironmentSeed: async seed => {
    const docs = seed.environments.map(e => environmentItemSchema.parse(e))
    return db
      .transaction(() => {
        if (list(db, 'environment').length > 0) return false
        for (const doc of docs) upsert(db, 'environment', doc.id, doc)
        upsert(db, 'environment-default', 'org', seed.orgDefault)
        for (const channel of seed.channels) seedChannel(db, channel)
        return true
      })
      .immediate()
  },
})

const cloudEnvironmentStore = (db: Db): CloudEnvironmentStore => ({
  getCloudEnvironment: async environmentId => {
    const doc = read(db, 'cloud-environment', environmentId)
    return doc === undefined ? undefined : cloudEnvironmentSchema.parse(doc)
  },
  putCloudEnvironment: async (environmentId, cloud) =>
    upsert(db, 'cloud-environment', environmentId, cloudEnvironmentSchema.parse(cloud)),
})

const putEnablement = (db: Db, enablement: PluginEnablement): void => {
  const doc = pluginEnablementSchema.parse(enablement)
  upsert(db, 'plugin', pluginKey(doc), doc)
}

const readMarketplace = (db: Db, repo: string) => {
  const doc = read(db, 'marketplace', marketplaceKey(repo))
  return doc === undefined ? undefined : marketplaceSchema.parse(doc)
}

const marketplaceStore = (db: Db): MarketplaceStore => ({
  putMarketplace: async (marketplace, off = []) => {
    const doc = marketplaceSchema.parse(marketplace)
    const { repo, revision } = doc
    return db
      .transaction(() => {
        if ((readMarketplace(db, repo)?.revision ?? 0) !== revision - 1) return false
        upsert(db, 'marketplace', marketplaceKey(repo), doc)
        for (const plugin of off) putEnablement(db, { repo, plugin, scope: 'off' })
        return true
      })
      .immediate()
  },
  getMarketplace: async repo => readMarketplace(db, repo),
  listMarketplaces: async () => list(db, 'marketplace').map(d => marketplaceSchema.parse(d)),
  putPluginEnablement: async enablement => putEnablement(db, enablement),
  listPluginEnablements: async () => list(db, 'plugin').map(d => pluginEnablementSchema.parse(d)),
})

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

const chatConfig = (db: Db): Pick<ConfigStore, ChatConfig> => ({
  putWorkspace: async identity => {
    const doc = workspaceIdentitySchema.parse(identity)
    upsert(db, 'workspace', doc.client, doc)
  },
  seedWorkspace: async identity => {
    const doc = workspaceIdentitySchema.parse(identity)
    seed(db, 'workspace', doc.client, doc)
  },
  getWorkspace: async client => {
    const doc = read(db, 'workspace', client)
    return doc === undefined ? undefined : workspaceIdentitySchema.parse(doc)
  },
  putBinding: async binding => {
    const doc = channelBindingItemSchema.parse(binding)
    upsert(db, 'binding', doc.channelId, doc)
  },
  addBinding: async binding => {
    const doc = channelBindingItemSchema.parse(binding)
    const { changes } = db
      .prepare(
        `INSERT INTO config_items (kind, id, json) VALUES ('binding', ?, ?) ON CONFLICT DO NOTHING`,
      )
      .run(doc.channelId, JSON.stringify(doc))
    return changes === 1
  },
  getBinding: async channelId => {
    const doc = read(db, 'binding', channelId)
    return doc === undefined ? undefined : channelBindingItemSchema.parse(doc)
  },
  listBindings: async () => list(db, 'binding').map(d => channelBindingItemSchema.parse(d)),
  putChannelDefaults: async defaults => {
    const doc = channelDefaultsSchema.parse(defaults)
    upsert(db, 'channel-defaults', doc.channelId, doc)
  },
  getChannelDefaults: async channelId => {
    const doc = read(db, 'channel-defaults', channelId)
    return doc === undefined ? undefined : channelDefaultsSchema.parse(doc)
  },
  listChannelDefaults: async () =>
    list(db, 'channel-defaults').map(d => channelDefaultsSchema.parse(d)),
})

const agentStore = (db: Db): AgentStore => ({
  getAgent: async id => {
    const doc = read(db, 'agent', id)
    return doc === undefined ? undefined : agentItemSchema.parse(doc)
  },
  putAgent: async (next, expected) => {
    const doc = agentItemSchema.parse(next)
    const json = JSON.stringify(doc)
    const result =
      expected === undefined
        ? db
            .prepare(
              `INSERT INTO config_items (kind, id, json) VALUES ('agent', ?, ?) ON CONFLICT DO NOTHING`,
            )
            .run(doc.id, json)
        : db
            .prepare(
              `UPDATE config_items SET json = ? WHERE kind = 'agent' AND id = ? AND json = ?`,
            )
            .run(json, doc.id, JSON.stringify(agentItemSchema.parse(expected)))
    return result.changes === 1
  },
})

const subscriptionStore = (db: Db): SubscriptionStore => ({
  saveSubscription: async settings => {
    db.transaction(() => {
      const doc = subscriptionForSave(settings, read(db, 'subscription', settings.id))
      upsert(db, 'subscription', doc.id, doc)
      if (!doc.on) return
      const activate = db.prepare(
        'INSERT INTO budget_subscription_tariffs (provider, model) VALUES (?, ?) ON CONFLICT DO NOTHING',
      )
      for (const model of doc.models) activate.run(doc.id, model)
    }).immediate()
  },
  getSubscription: async id => {
    const doc = read(db, 'subscription', id)
    return doc === undefined ? undefined : subscriptionSettingsSchema.parse(doc)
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

const assistantConfig = (db: Db): AssistantConfig => ({
  putProviderSettings: async settings => {
    upsert(db, 'providers', 'default', providerSettingsItemSchema.parse(settings))
  },
  seedProviderSettings: async settings =>
    seed(db, 'providers', 'default', providerSettingsItemSchema.parse(settings)),
  saveProvider: async (settings, { provider, capMicro }) => {
    const doc = providerSettingsItemSchema.parse(settings)
    db.transaction(() => {
      upsert(db, 'providers', 'default', doc)
      writeProviderCap(db, provider, capMicro)
    })()
  },
  getProviderSettings: async () => {
    const doc = read(db, 'providers', 'default')
    return doc === undefined ? undefined : providerSettingsItemSchema.parse(doc)
  },
  putConnector: async definition => {
    const doc = connectorDefinitionSchema.parse(definition)
    upsert(db, 'connector', doc.id, doc)
  },
  seedConnector: async definition => {
    const doc = connectorDefinitionSchema.parse(definition)
    seed(db, 'connector', doc.id, doc)
  },
  saveConnector: async (definition, available) => {
    const doc = connectorDefinitionSchema.parse(definition)
    db.transaction(() => {
      upsert(db, 'connector', doc.id, doc)
      if (available) writeAvailable(db, available)
    })()
  },
  getConnector: async id => {
    const doc = read(db, 'connector', id)
    return doc === undefined ? undefined : connectorDefinitionSchema.parse(doc)
  },
  listConnectors: async () => list(db, 'connector').map(d => connectorDefinitionSchema.parse(d)),
  getGitHubApp: async () => readGitHubApp(db),
  replaceGitHubApp: async app => {
    const doc = app ? githubAppSchema.parse(app) : null
    return db
      .transaction(() => {
        const replaced = readGitHubApp(db)
        upsert(db, 'github-app', 'default', doc)
        return replaced
      })
      .immediate()
  },
})

export const configStore = (db: Db): ConfigStore => ({
  ...chatConfig(db),
  ...assistantConfig(db),
  ...environmentStore(db),
  ...cloudEnvironmentStore(db),
  ...agentStore(db),
  ...marketplaceStore(db),
  ...subscriptionStore(db),
})
