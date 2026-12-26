import type { ModelRoute, RouteAccess } from '@learnn/execution'
import type { ModelAccess } from '@learnn/session'
import {
  isSecretRef,
  legacyProviderSettings,
  providerIsOn,
  savedInConsole,
  subscriptionProviderId,
  type AppConfig,
  type ConfigStore,
  type ProviderId,
  type ProviderSettings,
  type SandboxSnapshot,
  type SecretStore,
} from '@learnn/shared'

type ProviderConfig = Pick<AppConfig, 'anthropic' | 'openai' | 'openrouter' | 'providers'>
type KeyReader = Pick<SecretStore, 'get'>

/** What the environment says about providers: the settings and keys used until the console saves. */
export const environmentProviders = (config: ProviderConfig) => ({
  settings:
    config.providers ??
    (config.anthropic
      ? legacyProviderSettings(config.anthropic.model)
      : { models: [], defaultModel: '' }),
  hasKey: (p: ProviderId) => config[p] !== undefined,
})

/** The settings in force now: read from the store on every request, so a save needs no restart. */
export function currentProviders(
  store: Pick<ConfigStore, 'getProviderSettings'>,
  config: ProviderConfig,
): () => Promise<ModelAccess> {
  const environment = environmentProviders(config)
  return async () => {
    const stored = await store.getProviderSettings()
    const settings = stored && savedInConsole(stored) ? stored : environment.settings
    return { settings, isOn: p => providerIsOn(settings, p, environment.hasKey) }
  }
}

/** The key saved in the console, else the environment's; a host without the secrets keeps its own. */
export async function providerKey(
  config: ProviderConfig,
  secrets: KeyReader | undefined,
  { access }: ProviderSettings,
  id: ProviderId,
): Promise<string> {
  const ref = access?.[id]?.keyRef
  const key = ref && secrets ? await secrets.get(ref) : config[id]?.apiKey
  return key ?? ''
}

/** The routes a pi run may use now, with the key only the service holds. */
export function modelRoutes(
  config: ProviderConfig,
  store: Pick<ConfigStore, 'getProviderSettings'>,
  secrets: KeyReader | undefined,
): (route: ModelRoute) => Promise<RouteAccess | undefined> {
  const providers = currentProviders(store, config)
  return async ({ provider, model }) => {
    const { settings, isOn } = await providers()
    const entry = settings.models.find(m => m.id === model && m.provider === provider)
    if (!entry || !isOn(provider)) return undefined
    const { inputLimit, effort } = entry
    return { apiKey: await providerKey(config, secrets, settings, provider), inputLimit, effort }
  }
}

/** Disabled until a transport is supplied. A saved subscription alone grants no access. */
export function openCodeGoRoute(
  store: Pick<ConfigStore, 'getEnvironment' | 'getSubscription'>,
  secrets: KeyReader | undefined,
  transport?: typeof fetch,
) {
  if (!transport || !secrets) return undefined
  const keyForModel = async (model: string) => {
    const subscription = await store.getSubscription(subscriptionProviderId)
    if (!subscription?.on || !subscription.models.includes(model)) return undefined
    return secrets.get(subscription.keyRef)
  }
  return {
    transport,
    async keyFor({ agent, provider, model, environmentId }: SandboxSnapshot) {
      if (agent !== 'pi' || provider !== subscriptionProviderId || !environmentId?.trim())
        return undefined
      const saved = await store.getEnvironment(environmentId)
      if (
        saved?.id !== environmentId ||
        saved.agent !== agent ||
        saved.provider !== provider ||
        saved.model !== model
      )
        return undefined
      return keyForModel(model)
    },
  }
}

/** Reads a Connector key by its reference: saved in the console, or an environment variable. */
export const connectorKeys =
  (secrets: KeyReader | undefined, environment: (ref: string) => string | undefined) =>
  async (ref: string): Promise<string | undefined> =>
    isSecretRef(ref) ? secrets?.get(ref) : environment(ref)
