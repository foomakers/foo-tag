import {
  channelBindingItemSchema,
  channelDefaultsSchema,
  providerSettingsItemSchema,
  connectorDefinitionSchema,
  environmentItemSchema,
  environmentNameKey,
  sortEnvironments,
  workspaceIdentitySchema,
  type ChannelDefaults,
  type ConfigStore,
  type EnvironmentSeed,
  type EnvironmentStore,
} from '@learnn/shared'
import type { Db } from './open.js'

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

export const configStore = (db: Db): ConfigStore => ({
  ...environmentStore(db),
  putWorkspace: async identity => {
    const doc = workspaceIdentitySchema.parse(identity)
    upsert(db, 'workspace', doc.client, doc)
  },
  getWorkspace: async client => {
    const doc = read(db, 'workspace', client)
    return doc === undefined ? undefined : workspaceIdentitySchema.parse(doc)
  },
  putBinding: async binding => {
    const doc = channelBindingItemSchema.parse(binding)
    upsert(db, 'binding', doc.channelId, doc)
  },
  getBinding: async channelId => {
    const doc = read(db, 'binding', channelId)
    return doc === undefined ? undefined : channelBindingItemSchema.parse(doc)
  },
  listBindings: async () => list(db, 'binding').map(d => channelBindingItemSchema.parse(d)),
  putProviderSettings: async settings => {
    upsert(db, 'providers', 'default', providerSettingsItemSchema.parse(settings))
  },
  getProviderSettings: async () => {
    const doc = read(db, 'providers', 'default')
    return doc === undefined ? undefined : providerSettingsItemSchema.parse(doc)
  },
  putConnector: async definition => {
    const doc = connectorDefinitionSchema.parse(definition)
    upsert(db, 'connector', doc.id, doc)
  },
  getConnector: async id => {
    const doc = read(db, 'connector', id)
    return doc === undefined ? undefined : connectorDefinitionSchema.parse(doc)
  },
  listConnectors: async () => list(db, 'connector').map(d => connectorDefinitionSchema.parse(d)),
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
