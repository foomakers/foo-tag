import {
  lockedFields,
  sandboxProviderOf,
  type AgentId,
  type EnvironmentItem,
  type ModelEntry,
  type SandboxProviderName,
  type SandboxSnapshot,
  type ThreadSettings,
} from '@learnn/shared'
import { checkAgentConstraints } from './agent-constraints.js'
import { checkSubscription } from './subscriptions.js'

export type { SandboxSnapshot }

/** A value that cannot start a sandbox, and the valid ones. */
export interface StartRefusal {
  /** Name of the environment; its id when it no longer exists. */
  environment: string
  field: 'environment' | 'agent' | 'provider' | 'model'
  value: string
  allowed: readonly string[]
}

export type StartPlan =
  /** No snapshot: the deployment has no environment. */
  | { ok: true; provider: SandboxProviderName; snapshot?: SandboxSnapshot }
  | { ok: false; refusal: StartRefusal }

type Choices = Pick<ThreadSettings, 'model' | 'effort' | 'lockedAgent'>

function selectionOf(thread: Choices, environment: EnvironmentItem) {
  return {
    agent: thread.lockedAgent ?? environment.agent,
    provider: environment.provider,
    model: thread.model ?? environment.model,
  }
}

/** What the model is sent: nothing when it takes no effort. */
function effortOf(thread: Choices, environment: EnvironmentItem, model: ModelEntry | undefined) {
  if (!model?.effort) return undefined
  const locked = lockedFields(thread.lockedAgent).includes('effort')
  return locked ? thread.effort : (thread.effort ?? environment.effort)
}

function networkOf(environment: EnvironmentItem, agent: AgentId) {
  // Saving Claude Code clears the field. A locked agent must not inherit legacy cloud access.
  const network: EnvironmentItem['network'] =
    environment.agent === 'claude-code' && agent !== 'claude-code'
      ? { level: 'none' }
      : environment.network
  return network ? { network } : {}
}

/** Thread over environment, per field. A value that does not fit is refused, never replaced. */
export function planSandboxStart({
  environment,
  thread,
  access,
  agents,
  legacy,
}: {
  environment: EnvironmentItem | undefined
  thread: Choices
  access: Parameters<typeof checkAgentConstraints>[1]
  /** The agents this deployment can run. */
  agents: readonly AgentId[]
  /** The provider of a deployment without environments. */
  legacy: () => SandboxProviderName
}): StartPlan {
  if (!environment) return { ok: true, provider: legacy() }
  const { id: environmentId, name, setupScript, variables, autoStopMinutes } = environment
  const selection = selectionOf(thread, environment)
  const { agent, provider, model } = selection
  const refuse = (field: StartRefusal['field'], value: string, allowed: readonly string[]) =>
    ({ ok: false, refusal: { environment: name, field, value, allowed } }) as const
  if (!agents.includes(agent)) return refuse('agent', agent, agents)
  const misfit = checkAgentConstraints(selection, access)
  if (misfit)
    return refuse(misfit.field, misfit.field === 'model' ? model : provider, misfit.allowed)
  if (thread.model !== undefined && checkSubscription(provider).ok)
    return refuse('model', thread.model, [])
  const effort = effortOf(
    thread,
    environment,
    access.settings.models.find(m => m.provider === provider && m.id === model),
  )
  return {
    ok: true,
    provider: sandboxProviderOf[agent],
    snapshot: {
      environmentId,
      ...selection,
      ...(effort && { effort }),
      ...(agent === 'pi' && autoStopMinutes !== undefined && { autoStopMinutes }),
      setupScript,
      variables,
      ...networkOf(environment, agent),
    },
  }
}
