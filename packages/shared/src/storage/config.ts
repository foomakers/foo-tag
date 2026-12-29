import { z } from 'zod'
import type { AppConfig } from '../config.js'
import { githubAppRefSchema, keyHintSchema, newKeySchema, secretRefSchema } from './secrets.js'
import { efforts, type ProviderId, type ProviderSettings } from '../provider-settings.js'
import type { ConnectorDefinition } from '../connector-config.js'
import type { EnvironmentItem, EnvironmentSeed } from '../environment.js'
import { networkSchema } from '../network.js'
import { dockerImageSchema } from '../sandbox-config.js'
import { repositoryNameSchema, type MarketplaceStore } from '../marketplace.js'

/** References to the secrets the console saved, never the values (ADR-018). */
const slackAccessSchema = z.strictObject({
  botTokenRef: z.string().regex(/^slack\/bot-token:[1-9]\d*$/),
  signingSecretRef: z.string().regex(/^slack\/signing-secret:[1-9]\d*$/),
})

/** What an admin pastes to connect Slack (#174). */
export const slackTokensSchema = z.strictObject({
  botToken: newKeySchema,
  signingSecret: z.string().trim(),
})

/**
 * Non-secret configuration the store holds (ADR-010): chat-client identity and channel
 * bindings. `strict` schemas reject any extra field, so a `token`, `secret` or `key` can
 * never be stored. Secrets stay in the environment or in the `SecretStore`.
 */
export const workspaceIdentitySchema = z.strictObject({
  client: z.enum(['slack', 'telegram']),
  botUserId: z.string().min(1),
  botName: z.string().min(1),
  /** Set once the console saved the connection; the environment seed then leaves the item alone. */
  access: slackAccessSchema.optional(),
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

export const subscriptionProviderId = 'opencode-go'

/** Environment-only subscription. The key stays in the secrets service (ADR-018). */
export const subscriptionSettingsSchema = z.strictObject({
  id: z.literal(subscriptionProviderId),
  on: z.boolean(),
  models: z
    .array(z.string().trim().min(1))
    .min(1)
    .refine(ids => new Set(ids).size === ids.length, 'duplicate model id'),
  keyRef: secretRefSchema.startsWith('provider/opencode-go:'),
  keyHint: keyHintSchema,
})
export type SubscriptionSettings = z.infer<typeof subscriptionSettingsSchema>
type SubscriptionWrite = SubscriptionSettings | Pick<SubscriptionSettings, 'id' | 'on' | 'models'>

/** Resolve a keyless edit against the row protected by the adapter's atomic write. */
export function subscriptionForSave(change: SubscriptionWrite, stored: unknown) {
  if ('keyRef' in change || 'keyHint' in change) return subscriptionSettingsSchema.parse(change)
  const { keyRef, keyHint } = subscriptionSettingsSchema.parse(stored)
  return subscriptionSettingsSchema.parse({ ...change, keyRef, keyHint })
}

/** Keep the submitted id for the shared-use check, including named refusals. */
export const subscriptionChangeSchema = subscriptionSettingsSchema
  .pick({ on: true, models: true })
  .extend({ id: z.string().min(1), key: newKeySchema.optional() })
  .refine(({ key, models }) => !key || !models.some(model => model.includes(key)), {
    path: ['key'],
    message: 'key in model id',
  })

export interface SubscriptionStore {
  /** Atomically retain the current reference and hint when omitted. Add zero prices when on and keep prior prices. */
  saveSubscription(settings: SubscriptionWrite): Promise<void>
  getSubscription(id: SubscriptionSettings['id']): Promise<SubscriptionSettings | undefined>
}

/**
 * Absent field = org default (connectors: every enabled one); empty `connectors` = none.
 * Absent `repos` = the binding's own `repo`, allowed and default; empty `repos` = none.
 */
export const channelDefaultsSchema = z
  .strictObject({
    channelId: z.string().min(1),
    model: z.string().min(1).optional(),
    effort: z.enum(efforts).optional(),
    connectors: z.array(z.string().min(1)).optional(),
    repos: z.array(repositoryNameSchema).optional(),
    defaultRepo: z.string().optional(),
    environmentId: z.string().min(1).optional(),
  })
  .refine(d => d.defaultRepo === undefined || d.repos?.includes(d.defaultRepo), {
    message: 'the default repository must be an allowed one',
    path: ['defaultRepo'],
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

/** Environments and the org default. There is no delete. */
export interface EnvironmentStore {
  /**
   * Conditional write: creates or replaces by `id`; false (nothing written) when another
   * environment has the same name. Rejects an item that fails the schema.
   */
  putEnvironment(environment: EnvironmentItem): Promise<boolean>
  getEnvironment(id: string): Promise<EnvironmentItem | undefined>
  /** In name order, ignoring case. */
  listEnvironments(): Promise<EnvironmentItem[]>
  /** Conditional write: false (nothing written) for an unknown id. */
  setOrgDefaultEnvironment(id: string): Promise<boolean>
  /** Its id. */
  getOrgDefaultEnvironment(): Promise<string | undefined>
  /**
   * Idempotent claim: writes the whole seed only when no environment exists, else false (nothing
   * written). A channel keeps its other defaults and an environment it already has. Rejects an
   * environment that fails the schema.
   */
  applyEnvironmentSeed(seed: EnvironmentSeed): Promise<boolean>
}

/** The Managed Agents environment that carries an environment's network rules. */
export const cloudEnvironmentSchema = z.strictObject({
  cloudId: z.string().min(1),
  /** The rules it was last given. */
  network: networkSchema,
})
export type CloudEnvironment = z.infer<typeof cloudEnvironmentSchema>

/** By environment id. */
export interface CloudEnvironmentStore {
  getCloudEnvironment(environmentId: string): Promise<CloudEnvironment | undefined>
  /** Single-row upsert; rejects (nothing written) an item that fails the schema. */
  putCloudEnvironment(environmentId: string, cloud: CloudEnvironment): Promise<void>
}

const claudeCode = {
  id: z.literal('claude-code'),
  image: dockerImageSchema,
  default: z.literal(false),
}

/** Only Docker agents have install records. Pi is always active and the default (ADR-024). */
export const agentItemSchema = z.union([
  z.strictObject({
    id: z.literal('pi'),
    image: dockerImageSchema,
    default: z.literal(true),
    state: z.literal('active'),
  }),
  z.strictObject({ ...claudeCode, state: z.literal('off') }),
  z.strictObject({ ...claudeCode, state: z.literal('active') }),
  z.strictObject({
    ...claudeCode,
    state: z.literal('installing'),
    attemptId: z.string().trim().min(1),
    // Epoch milliseconds. Only claims from before lease tracking lack this field.
    lease: z
      .strictObject({ phase: z.enum(['queued', 'building']), expiresAt: z.int().positive() })
      .optional(),
  }),
  z.strictObject({ ...claudeCode, state: z.literal('failed'), reason: z.string().trim().min(1) }),
])
export type AgentItem = z.infer<typeof agentItemSchema>

export interface AgentStore {
  getAgent(id: AgentItem['id']): Promise<AgentItem | undefined>
  /** Compare the full record, including the build attempt. Undefined claims an absent record. */
  putAgent(next: AgentItem, expected: AgentItem | undefined): Promise<boolean>
}

/** Workspace identity, channel bindings, settings, environments, agents and marketplaces. */
export interface ConfigStore
  extends EnvironmentStore,
    CloudEnvironmentStore,
    AgentStore,
    MarketplaceStore,
    SubscriptionStore {
  /** Single-row upsert; rejects (nothing written) a document carrying any unknown field. */
  putWorkspace(identity: WorkspaceIdentity): Promise<void>
  /** Conditional write: like `putWorkspace`, unless the console saved the item (`access`). */
  seedWorkspace(identity: WorkspaceIdentity): Promise<void>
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

export async function seedPi(store: AgentStore, image: string | undefined): Promise<void> {
  if (image) await store.putAgent({ id: 'pi', image, state: 'active', default: true }, undefined)
}

/**
 * Idempotent seed of the store from the env-derived config: seeding twice leaves the same
 * items. Only non-secret fields are copied; what the console saved stays.
 */
export async function seedFromConfig(store: ConfigStore, config: AppConfig): Promise<void> {
  for (const client of ['slack', 'telegram'] as const) {
    const c = config[client]
    if (c) await store.seedWorkspace({ client, botUserId: c.botUserId, botName: c.botName })
  }
  if (config.providers) await store.seedProviderSettings(config.providers)
  await seedBindings(store, config.channels)
  for (const definition of config.connectors ?? []) await store.seedConnector(definition)
  await seedPi(store, config.piImage)
}
