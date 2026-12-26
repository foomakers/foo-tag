import type { EnvironmentsDeps } from '@learnn/collaboration'
import {
  agentChoices,
  checkAgentConstraints,
  checkEnvironmentSecrets,
  isClaudeCodeActive,
} from '@learnn/execution'
import type { AppConfig, ConfigStore } from '@learnn/shared'
import { currentProviders } from './provider-access.js'

export type EnvironmentConfig = Pick<EnvironmentsDeps, 'store' | 'rules' | 'findSecret'>

/** The stored environments with the checks of the providers in force. */
export function environmentDeps(
  config: AppConfig,
  store: EnvironmentConfig['store'] & Pick<ConfigStore, 'getProviderSettings' | 'getAgent'>,
): EnvironmentConfig {
  const providers = currentProviders(store, config)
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
