import { checkSubscription } from '@learnn/execution'
import {
  keyHint,
  providerChangeSchema,
  providerIds,
  providerIsOn,
  savedInConsole,
  providerSettingsItemSchema,
  subscriptionChangeSchema,
  subscriptionProviderId,
  type BudgetStore,
  type ConfigStore,
  type Logger,
  type ModelEntry,
  type ProviderAccess,
  type ProviderChange,
  type ProviderId,
  type ProviderSettings,
  type SecretStore,
  type SubscriptionStore,
} from '@learnn/shared'
import type { KeyVerdict } from './providers/key-check.js'

export type { KeyVerdict }

export interface ProviderAdminDeps {
  config: Pick<ConfigStore, 'getProviderSettings' | 'saveProvider'>
  caps: Pick<BudgetStore, 'getProviderCaps'>
  /** Write-only: a stored key is never read here (ADR-018). */
  secrets: Pick<SecretStore, 'put'>
  /** What applies until the console saves: the environment's settings and keys. */
  environment: { settings: ProviderSettings; hasKey: (p: ProviderId) => boolean }
  checkKey: (id: ProviderId, key: string) => Promise<KeyVerdict>
  logger: Pick<Logger, 'info'>
}

type Model = Omit<ModelEntry, 'provider'>

export interface ProviderView {
  id: ProviderId
  /** Null when the provider has no key yet. */
  key: { source: 'environment' } | { source: 'console'; hint: string } | null
  on: boolean
  models: Model[]
  /** Monthly cap; null is no cap. */
  capUsd: number | null
}

export type ProviderSaveOutcome =
  /** `defaultModel` is set when the save moved the default. */
  | { status: 'saved'; defaultModel?: string }
  | { status: 'invalid'; field: string }
  | { status: 'key-required' | 'key-refused' | 'key-unreachable' }

const MICRO = 1_000_000

const current = async ({ config, environment }: ProviderAdminDeps) => {
  const stored = await config.getProviderSettings()
  return stored && savedInConsole(stored) ? stored : environment.settings
}

const modelsOf = (settings: ProviderSettings, id: ProviderId): Model[] =>
  settings.models.filter(m => m.provider === id).map(({ provider: _, ...model }) => model)

const viewOf = (
  { environment }: ProviderAdminDeps,
  settings: ProviderSettings,
  id: ProviderId,
  capMicro: number | undefined,
): ProviderView => {
  const hint = settings.access?.[id]?.keyHint
  const inherited = environment.hasKey(id) ? { source: 'environment' as const } : null
  return {
    id,
    key: hint ? { source: 'console', hint } : inherited,
    on: providerIsOn(settings, id, environment.hasKey),
    models: modelsOf(settings, id),
    capUsd: capMicro === undefined ? null : capMicro / MICRO,
  }
}

export async function listProviders(
  deps: ProviderAdminDeps,
): Promise<{ defaultModel: string; providers: ProviderView[] }> {
  const [settings, caps] = await Promise.all([current(deps), deps.caps.getProviderCaps()])
  return {
    defaultModel: settings.defaultModel,
    providers: providerIds.map(id => viewOf(deps, settings, id, caps[id])),
  }
}

/** The settings with the change applied; the default moves only when the change makes it unusable. */
function applied(
  { environment }: ProviderAdminDeps,
  settings: ProviderSettings,
  { id, models }: ProviderChange,
  access: ProviderAccess,
) {
  const next = {
    ...settings,
    models: [
      ...settings.models.filter(m => m.provider !== id),
      ...models.map(model => ({ ...model, provider: id })),
    ],
    access: { ...settings.access, [id]: access },
  }
  const usable = next.models.filter(m => providerIsOn(next, m.provider, environment.hasKey))
  const keeps = (list: ModelEntry[]) => list.some(m => m.id === settings.defaultModel)
  if (keeps(usable) || (!usable.length && keeps(next.models))) return next
  return { ...next, defaultModel: (usable[0] ?? next.models[0])?.id ?? '' }
}

function changedFields(before: ProviderView, change: ProviderChange): string[] {
  const same = (field: 'on' | 'models' | 'capUsd') =>
    JSON.stringify(before[field]) === JSON.stringify(change[field])
  return [
    ...(['on', 'models', 'capUsd'] as const).filter(field => !same(field)),
    ...(change.key ? ['key'] : []),
  ]
}

const invalid = (field: PropertyKey | undefined): ProviderSaveOutcome => ({
  status: 'invalid',
  field: typeof field === 'string' ? field : 'change',
})

/** Why a change cannot be saved, decided before the provider is asked anything. */
function refusal(
  deps: ProviderAdminDeps,
  settings: ProviderSettings,
  change: ProviderChange,
): ProviderSaveOutcome | undefined {
  const { id, on, key } = change
  if (!key && !settings.access?.[id]?.keyRef && !deps.environment.hasKey(id))
    return { status: 'key-required' }
  // It would be stored and shown with the setting.
  if (key && JSON.stringify(change.models).includes(key)) return invalid('key')
  const { success } = providerSettingsItemSchema.safeParse(applied(deps, settings, change, { on }))
  return success ? undefined : invalid('models')
}

/** The key to use from now on: the new one, stored as a secret, or the one already saved. */
async function accessFor(
  { secrets }: ProviderAdminDeps,
  settings: ProviderSettings,
  { id, on, key }: ProviderChange,
): Promise<ProviderAccess> {
  if (!key) return { ...settings.access?.[id], on }
  return { on, keyRef: await secrets.put(`provider/${id}`, key), keyHint: keyHint(key) }
}

/**
 * Saves one provider: the key is checked, stored as a secret, then its reference is saved with the
 * settings and the cap in one write. A failure at any step leaves the previous key in use; a
 * secrets or store failure throws.
 */
export async function saveProvider(
  deps: ProviderAdminDeps,
  actor: string,
  request: unknown,
): Promise<ProviderSaveOutcome> {
  const { data: change, error } = providerChangeSchema.safeParse(request)
  if (!change) return invalid(error.issues[0]?.path[0])
  const { id, key, capUsd } = change
  const settings = await current(deps)
  const refused = refusal(deps, settings, change)
  if (refused) return refused
  const verdict = key ? await deps.checkKey(id, key) : 'accepted'
  if (verdict !== 'accepted') return { status: `key-${verdict}` }

  const before = viewOf(deps, settings, id, (await deps.caps.getProviderCaps())[id])
  const next = applied(deps, settings, change, await accessFor(deps, settings, change))
  const capMicro = capUsd === null ? undefined : Math.round(capUsd * MICRO)
  await deps.config.saveProvider(next, { provider: id, capMicro })
  const fields = changedFields(before, change)
  deps.logger.info({ actor, target: `provider ${id}`, fields }, 'console setting saved')
  const { defaultModel } = next
  return { status: 'saved', ...(defaultModel !== settings.defaultModel && { defaultModel }) }
}

export interface SubscriptionAdminDeps extends Pick<ProviderAdminDeps, 'secrets' | 'logger'> {
  config: SubscriptionStore
  checkKey: (key: string) => Promise<KeyVerdict>
}

export async function viewSubscription({ config }: SubscriptionAdminDeps) {
  const id = subscriptionProviderId
  const stored = await config.getSubscription(id)
  if (!stored) return { id, on: false, models: [], key: null }
  const { on, models, keyHint: hint } = stored
  return { id, on, models, key: { source: 'console', hint } }
}

type Refusal = Extract<ReturnType<typeof checkSubscription>, { ok: false }>['reason']
export type SubscriptionSaveOutcome = ProviderSaveOutcome | { status: Refusal | 'unavailable' }

/** A successful probe allows one new version. Only the atomic settings write makes it effective. */
export async function saveSubscription(
  deps: SubscriptionAdminDeps | undefined,
  actor: string,
  request: unknown,
): Promise<SubscriptionSaveOutcome> {
  const { data: change, error } = subscriptionChangeSchema.safeParse(request)
  if (!change) return invalid(error.issues[0]?.path[0])
  const { on, models, key } = change
  const check = checkSubscription(change.id, key)
  if (!check.ok) return { status: check.reason }
  if (!deps) return { status: 'unavailable' }
  const { provider: id } = check
  const before = await deps.config.getSubscription(id)
  const settings = { id, on, models }
  if (key) {
    const verdict = await deps.checkKey(key)
    if (verdict !== 'accepted') return { status: `key-${verdict}` }
    const keyRef = await deps.secrets.put(`provider/${id}`, key)
    await deps.config.saveSubscription({ ...settings, keyRef, keyHint: keyHint(key) })
  } else {
    if (!before) return { status: 'key-required' }
    await deps.config.saveSubscription(settings)
  }
  const fields: string[] = (['on', 'models'] as const).filter(
    field => JSON.stringify(before?.[field]) !== JSON.stringify(change[field]),
  )
  if (key) fields.push('key')
  deps.logger.info({ actor, target: `subscription ${id}`, fields }, 'console setting saved')
  return { status: 'saved' }
}
