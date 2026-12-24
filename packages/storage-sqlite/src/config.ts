import {
  channelBindingItemSchema,
  providerSettingsItemSchema,
  connectorDefinitionSchema,
  workspaceIdentitySchema,
  type ConfigStore,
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
const SAVED = { providers: '$.access', connector: '$.channels' } as const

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

type ChatConfig = 'putWorkspace' | 'getWorkspace' | 'putBinding' | 'getBinding' | 'listBindings'

const chatConfig = (db: Db): Pick<ConfigStore, ChatConfig> => ({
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
  listBindings: async () =>
    (
      db.prepare(`SELECT json FROM config_items WHERE kind = 'binding' ORDER BY id`).all() as {
        json: string
      }[]
    ).map(r => channelBindingItemSchema.parse(JSON.parse(r.json))),
})

const assistantConfig = (db: Db): Omit<ConfigStore, ChatConfig> => ({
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
  listConnectors: async () =>
    (
      db.prepare(`SELECT json FROM config_items WHERE kind = 'connector' ORDER BY id`).all() as {
        json: string
      }[]
    ).map(r => connectorDefinitionSchema.parse(JSON.parse(r.json))),
})

export const configStore = (db: Db): ConfigStore => ({ ...chatConfig(db), ...assistantConfig(db) })
