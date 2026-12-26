import type {
  AgentId,
  ConstraintRefusal,
  EnvironmentItem,
  ProviderId,
  ProviderSettings,
} from '@learnn/shared'
import { dockerAgents } from '../agents/catalogue.js'
import { subscriptionIds } from './subscriptions.js'

/** The settings in force and which providers are on. */
interface ProviderAccess {
  settings: ProviderSettings
  isOn: (provider: ProviderId) => boolean
  subscription?: { id: (typeof subscriptionIds)[number]; on: boolean; models: string[] }
}

/** The providers an agent can use now, with their models. Managed Agents runs Claude only (ADR-004). */
export const agentChoices = (agent: AgentId, { settings, isOn, subscription }: ProviderAccess) => {
  const providers: readonly ProviderId[] =
    agent === 'managed-agents' ? ['anthropic'] : dockerAgents[agent].providers
  const choices: { provider: EnvironmentItem['provider']; models: string[] }[] = providers
    .filter(isOn)
    .map(provider => ({
      provider,
      models: settings.models.filter(m => m.provider === provider).map(m => m.id),
    }))
  if (agent === 'pi' && subscription?.on && subscriptionIds.includes(subscription.id))
    choices.push({ provider: subscription.id, models: subscription.models })
  return choices
}

export function checkAgentConstraints(
  { agent, provider, model }: Pick<EnvironmentItem, 'agent' | 'provider' | 'model'>,
  access: ProviderAccess,
): ConstraintRefusal | undefined {
  const choices = agentChoices(agent, access)
  const choice = choices.find(c => c.provider === provider)
  if (!choice) return { field: 'provider', allowed: choices.map(c => c.provider) }
  return choice.models.includes(model) ? undefined : { field: 'model', allowed: choice.models }
}
