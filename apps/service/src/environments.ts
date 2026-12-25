import type { EnvironmentsDeps } from '@learnn/collaboration'
import { agentChoices, checkAgentConstraints, checkEnvironmentSecrets } from '@learnn/execution'
import type { AppConfig, ConfigStore } from '@learnn/shared'
import { currentProviders } from './provider-access.js'

export type EnvironmentConfig = Pick<EnvironmentsDeps, 'store' | 'rules' | 'findSecret'>

/** The stored environments with the checks of the providers in force. */
export function environmentDeps(
  config: AppConfig,
  store: EnvironmentConfig['store'] & Pick<ConfigStore, 'getProviderSettings'>,
): EnvironmentConfig {
  const providers = currentProviders(store, config)
  return {
    store,
    findSecret: checkEnvironmentSecrets,
    rules: async () => {
      const access = await providers()
      return {
        check: environment => checkAgentConstraints(environment, access),
        agents: {
          pi: agentChoices('pi', access),
          'managed-agents': agentChoices('managed-agents', access),
        },
      }
    },
  }
}
