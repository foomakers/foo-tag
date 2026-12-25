import {
  providerIds,
  type AgentId,
  type ConstraintRefusal,
  type EnvironmentItem,
  type ProviderId,
  type ProviderSettings,
} from '@learnn/shared'

/** The settings in force and which providers are on. */
interface ProviderAccess {
  settings: ProviderSettings
  isOn: (provider: ProviderId) => boolean
}

/** The providers an agent can use now, with their models. Managed Agents runs Claude only (ADR-004). */
export const agentChoices = (agent: AgentId, { settings, isOn }: ProviderAccess) =>
  providerIds
    .filter(p => isOn(p) && (agent === 'pi' || p === 'anthropic'))
    .map(provider => ({
      provider,
      models: settings.models.filter(m => m.provider === provider).map(m => m.id),
    }))

export function checkAgentConstraints(
  { agent, provider, model }: Pick<EnvironmentItem, 'agent' | 'provider' | 'model'>,
  access: ProviderAccess,
): ConstraintRefusal | undefined {
  const choices = agentChoices(agent, access)
  const choice = choices.find(c => c.provider === provider)
  if (!choice) return { field: 'provider', allowed: choices.map(c => c.provider) }
  return choice.models.includes(model) ? undefined : { field: 'model', allowed: choice.models }
}
