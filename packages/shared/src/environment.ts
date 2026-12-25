import { z } from 'zod'
import { efforts, providerIds } from './provider-settings.js'
import type { SandboxConfig, SandboxProviderName } from './sandbox-config.js'

export const agentIds = ['pi', 'managed-agents'] as const
export type AgentId = (typeof agentIds)[number]

const variableSchema = z.strictObject({
  name: z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/),
  /** One line. */
  value: z.string().regex(/^[^\r\n\0]*$/),
})

/** How long an idle pi sandbox is kept, for an environment that does not say. */
export const DEFAULT_AUTO_STOP_MINUTES = 30

/**
 * What a sandbox starts from. Nothing here is secret: strict schema, and `checkEnvironmentSecrets`
 * (execution) runs before every save.
 */
export const environmentItemSchema = z
  .strictObject({
    id: z.string().min(1),
    name: z.string().trim().min(1).max(80),
    agent: z.enum(agentIds),
    /** The AI provider. */
    provider: z.enum(providerIds),
    model: z.string().min(1),
    /** Absent: the provider's own default. */
    effort: z.enum(efforts).optional(),
    setupScript: z.string().max(10_000).default(''),
    variables: z
      .array(variableSchema)
      .max(50)
      .superRefine((variables, ctx) => {
        const seen = new Set<string>()
        variables.forEach(({ name }, index) => {
          if (seen.has(name))
            ctx.addIssue({ code: 'custom', path: [index, 'name'], message: 'duplicate name' })
          seen.add(name)
        })
      })
      .default([]),
    /** pi only: how long its sandbox waits for the next run; 0 ends it with its run. */
    autoStopMinutes: z.number().int().min(0).max(240).optional(),
  })
  .refine(e => e.agent === 'pi' || e.autoStopMinutes === undefined, {
    message: 'only pi has an auto-stop time',
    path: ['autoStopMinutes'],
  })
export type EnvironmentItem = z.infer<typeof environmentItemSchema>

/** What a sandbox starts with, read once at its start. Nothing in it is secret (ADR-019). */
export type SandboxSnapshot = Omit<EnvironmentItem, 'id' | 'name'> & { environmentId: string }

/** Minutes an idle sandbox is kept: none without an environment. */
export const autoStopMinutesOf = (
  environment: Pick<EnvironmentItem, 'autoStopMinutes'> | undefined,
): number => (environment ? (environment.autoStopMinutes ?? DEFAULT_AUTO_STOP_MINUTES) : 0)

/** Two environments with the same key have the same name. */
export const environmentNameKey = (name: string): string => name.trim().toLowerCase()

/** In name order, ignoring case. */
export const sortEnvironments = (items: EnvironmentItem[]): EnvironmentItem[] =>
  [...items].sort((a, b) => (environmentNameKey(a.name) < environmentNameKey(b.name) ? -1 : 1))

/** The first environments and who uses them. */
export interface EnvironmentSeed {
  environments: EnvironmentItem[]
  /** An environment id. */
  orgDefault: string
  channels: { channelId: string; environmentId: string }[]
}

const agentOf: Record<SandboxProviderName, AgentId> = {
  'docker-pi': 'pi',
  'managed-agents': 'managed-agents',
}
/** ADR-004's sandbox provider that runs each agent. */
export const sandboxProviderOf: Record<AgentId, SandboxProviderName> = {
  pi: 'docker-pi',
  'managed-agents': 'managed-agents',
}
const agentNames: Record<AgentId, string> = { pi: 'pi', 'managed-agents': 'Managed Agents' }

/** One environment per agent the sandbox configuration uses; the agent is its id. */
export function environmentSeed(
  { provider, channelOverrides }: SandboxConfig,
  model: string,
): EnvironmentSeed {
  const orgDefault = agentOf[provider]
  const channels = Object.entries(channelOverrides).map(([channelId, override]) => ({
    channelId,
    environmentId: agentOf[override],
  }))
  const agents = new Set([orgDefault, ...channels.map(c => c.environmentId)])
  const environments = [...agents].map(agent => ({
    id: agent,
    name: agentNames[agent],
    agent,
    provider: 'anthropic' as const,
    model,
    setupScript: '',
    variables: [],
  }))
  return { environments, orgDefault, channels }
}

/** Where a secret was found; never the value. */
export type SecretRefusal =
  | { field: 'name' | 'setupScript'; rule: 'value' }
  | { field: 'variables'; variable: string; rule: 'name' | 'value' }

/** The field that does not fit the agent or the providers, and what it may be. */
export interface ConstraintRefusal {
  field: 'provider' | 'model'
  allowed: string[]
}

/** The thread settings a sandbox of this agent fixes for the life of its thread. */
export const lockedFields = (
  agent: AgentId | undefined,
): readonly ('environmentId' | 'model' | 'effort')[] => {
  if (!agent) return []
  return agent === 'managed-agents' ? ['environmentId', 'model', 'effort'] : ['environmentId']
}
