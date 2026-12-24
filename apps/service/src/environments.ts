import type { EnvironmentsDeps } from '@learnn/collaboration'
import { agentChoices, checkAgentConstraints, checkEnvironmentSecrets } from '@learnn/execution'
import { providerAccess, type AppConfig } from '@learnn/shared'

export type EnvironmentConfig = Pick<EnvironmentsDeps, 'store' | 'check' | 'findSecret' | 'agents'>

/** The stored environments with the checks of the configured providers. */
export function environmentDeps(
  config: AppConfig,
  store: EnvironmentConfig['store'],
): EnvironmentConfig {
  const access = providerAccess(config)
  return {
    store,
    check: environment => checkAgentConstraints(environment, access),
    findSecret: checkEnvironmentSecrets,
    agents: {
      pi: agentChoices('pi', access),
      'managed-agents': agentChoices('managed-agents', access),
    },
  }
}
