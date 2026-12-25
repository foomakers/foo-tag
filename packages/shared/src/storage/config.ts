import { z } from 'zod'
import type { AppConfig } from '../config.js'
import { efforts, type ProviderId, type ProviderSettings } from '../provider-settings.js'
import type { ConnectorDefinition } from '../connector-config.js'
import { githubAppRefSchema } from './secrets.js'

/**
 * Non-secret configuration the store holds (ADR-010): chat-client identity and channel
 * bindings. `strict` schemas reject any extra field, so a `token`, `secret` or `key` can
 * never be stored. Secrets stay in the environment.
 */
export const workspaceIdentitySchema = z.strictObject({
  client: z.enum(['slack', 'telegram']),
  botUserId: z.string().min(1),
  botName: z.string().min(1),
})
export type WorkspaceIdentity = z.infer<typeof workspaceIdentitySchema>

export const channelBindingItemSchema = z.strictObject({
  channelId: z.string().min(1),
  /** The name the chat client gave when the channel was linked in the console. */
  name: z.string().min(1).optional(),
  repo: z.string().min(1).optional(),
  allowlist: z.array(z.string()).default([]),
  admins: z.array(z.string()).default([]),
  tracker: z.enum(['github', 'linear']).optional(),
  connectors: z.array(z.string().min(1)).optional(),
})
export type ChannelBindingItem = z.infer<typeof channelBindingItemSchema>

/** The monthly cap saved with a provider's settings; `undefined` removes it. */
export interface ProviderCapChange {
  provider: ProviderId
  capMicro: number | undefined
}

/** Absent field = org default (connectors: every enabled one); empty `connectors` = none. */
export const channelDefaultsSchema = z.strictObject({
  channelId: z.string().min(1),
  model: z.string().min(1).optional(),
  effort: z.enum(efforts).optional(),
  connectors: z.array(z.string().min(1)).optional(),
})
export type ChannelDefaults = z.infer<typeof channelDefaultsSchema>

/** The GitHub App saved in the console (#177): its key stays in the secrets service. */
export const githubAppSchema = z.strictObject({
  appId: z
    .string()
    .trim()
    .regex(/^[1-9]\d*$/),
  keyRef: githubAppRefSchema,
})
export type GitHubAppSettings = z.infer<typeof githubAppSchema>

/** What an admin saves: always both, so an App never runs with the key of another. */
export const githubAppChangeSchema = z.strictObject({
  appId: githubAppSchema.shape.appId,
  privateKey: z.string(),
})

/** Workspace identity and channel bindings. Each is one JSON document. */
export interface ConfigStore {
  /** Single-row upsert; rejects (nothing written) a document carrying any unknown field. */
  putWorkspace(identity: WorkspaceIdentity): Promise<void>
  getWorkspace(client: WorkspaceIdentity['client']): Promise<WorkspaceIdentity | undefined>
  /** Single-row upsert; rejects (nothing written) a document carrying any unknown field. */
  putBinding(binding: ChannelBindingItem): Promise<void>
  /** Conditional write: false, with nothing written, when the channel already has a binding. */
  addBinding(binding: ChannelBindingItem): Promise<boolean>
  getBinding(channelId: string): Promise<ChannelBindingItem | undefined>
  /** Bindings ordered by `channelId`. */
  listBindings(): Promise<ChannelBindingItem[]>
  /** Single-row upsert; rejects (nothing written) settings that fail the schema. */
  putProviderSettings(settings: ProviderSettings): Promise<void>
  getProviderSettings(): Promise<ProviderSettings | undefined>
  /** Conditional write: like `putProviderSettings`, unless the console saved the item (`access`). */
  seedProviderSettings(settings: ProviderSettings): Promise<void>
  /** All-or-nothing write (2 items): the settings and one provider's monthly cap. */
  saveProvider(settings: ProviderSettings, cap: ProviderCapChange): Promise<void>
  /** Single-row upsert by `id`; rejects (nothing written) a definition carrying any unknown field. */
  putConnector(definition: ConnectorDefinition): Promise<void>
  /** Conditional write: like `putConnector`, unless the console saved the item (`channels`). */
  seedConnector(definition: ConnectorDefinition): Promise<void>
  /**
   * All-or-nothing write (2 items): the definition and, when `available` names its entry in
   * `ConnectorStateStore`, that entry marked available.
   */
  saveConnector(definition: ConnectorDefinition, available?: string): Promise<void>
  getConnector(id: string): Promise<ConnectorDefinition | undefined>
  /** Definitions ordered by `id`. */
  listConnectors(): Promise<ConnectorDefinition[]>
  /** Single-row upsert replacing the whole item; rejects (nothing written) an unknown field or value. */
  putChannelDefaults(defaults: ChannelDefaults): Promise<void>
  getChannelDefaults(channelId: string): Promise<ChannelDefaults | undefined>
  /** Items ordered by `channelId`. */
  listChannelDefaults(): Promise<ChannelDefaults[]>
  getGitHubApp(): Promise<GitHubAppSettings | undefined>
  /**
   * Single-row upsert, `undefined` removes; returns what it replaced, each to one of N concurrent
   * callers. Rejects (nothing written) an unknown field or value.
   */
  replaceGitHubApp(app: GitHubAppSettings | undefined): Promise<GitHubAppSettings | undefined>
}

/** Upserts the env-declared channels only: a link made in the console stays, and so does its name. */
export async function seedBindings(
  store: Pick<ConfigStore, 'addBinding' | 'getBinding' | 'putBinding'>,
  channels: AppConfig['channels'],
): Promise<void> {
  for (const b of channels) {
    const item = {
      channelId: b.channelId,
      ...(b.repo ? { repo: b.repo } : {}),
      allowlist: b.allowlist,
      admins: b.admins,
      ...(b.tracker ? { tracker: b.tracker } : {}),
      ...(b.connectors ? { connectors: b.connectors } : {}),
    }
    if (await store.addBinding(item)) continue
    const name = (await store.getBinding(b.channelId))?.name
    await store.putBinding({ ...item, ...(name && { name }) })
  }
}

/**
 * Idempotent seed of the store from the env-derived config: seeding twice leaves the same
 * items. Only non-secret fields are copied; what the console saved stays.
 */
export async function seedFromConfig(store: ConfigStore, config: AppConfig): Promise<void> {
  for (const client of ['slack', 'telegram'] as const) {
    const c = config[client]
    if (c) await store.putWorkspace({ client, botUserId: c.botUserId, botName: c.botName })
  }
  if (config.providers) await store.seedProviderSettings(config.providers)
  await seedBindings(store, config.channels)
  for (const definition of config.connectors ?? []) await store.seedConnector(definition)
}
