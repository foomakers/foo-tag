import type { EnvironmentsDeps } from '@learnn/collaboration'
import {
  agentChoices,
  checkAgentConstraints,
  checkEnvironmentSecrets,
  isClaudeCodeActive,
} from '@learnn/execution'
import { subscriptionProviderId, type AppConfig, type ConfigStore } from '@learnn/shared'
import { currentProviders } from './provider-access.js'

export type EnvironmentConfig = Pick<EnvironmentsDeps, 'store' | 'rules' | 'findSecret'>

/** Only environment checks and sandbox plans see the subscription. No key material travels with it. */
export function environmentAccess(
  config: AppConfig,
  store: Pick<ConfigStore, 'getProviderSettings' | 'getSubscription'>,
  openCodeGoTransport?: typeof fetch,
) {
  const providers = currentProviders(store, config)
  if (!openCodeGoTransport) return providers
  return async () => {
    const [access, saved] = await Promise.all([
      providers(),
      store.getSubscription(subscriptionProviderId),
    ])
    if (!saved) return access
    const { id, on, models } = saved
    return { ...access, subscription: { id, on, models } }
  }
}

/** The stored environments with the checks of the providers in force. */
export function environmentDeps(
  config: AppConfig,
  store: EnvironmentConfig['store'] &
    Pick<ConfigStore, 'getProviderSettings' | 'getAgent' | 'getSubscription'>,
  openCodeGoTransport?: typeof fetch,
): EnvironmentConfig {
  const providers = environmentAccess(config, store, openCodeGoTransport)
  return {
    store,
    findSecret: checkEnvironmentSecrets,
    rules: async () => {
      const [access, claude] = await Promise.all([providers(), isClaudeCodeActive(store)])
      const agents = {
        pi: agentChoices('pi', access),
        'managed-agents': agentChoices('managed-agents', access),
        ...(claude && { 'claude-code': agentChoices('claude-code', access) }),
      }
      return {
        agents,
        check: environment =>
          Object.hasOwn(agents, environment.agent)
            ? checkAgentConstraints(environment, access)
            : { field: 'agent', allowed: Object.keys(agents) },
      }
    },
  }
}
