import { z } from 'zod'
import { efforts, providerIds } from './provider-settings.js'

export const agentIds = ['pi', 'managed-agents'] as const
export type AgentId = (typeof agentIds)[number]

const variableSchema = z.strictObject({
  name: z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/),
  /** One line. */
  value: z.string().regex(/^[^\r\n\0]*$/),
})

/**
 * What a sandbox starts from. Nothing here is secret: strict schema, and `checkEnvironmentSecrets`
 * (execution) runs before every save.
 */
export const environmentItemSchema = z.strictObject({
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
})
export type EnvironmentItem = z.infer<typeof environmentItemSchema>

/** Two environments with the same key have the same name. */
export const environmentNameKey = (name: string): string => name.trim().toLowerCase()

/** In name order, ignoring case. */
export const sortEnvironments = (items: EnvironmentItem[]): EnvironmentItem[] =>
  [...items].sort((a, b) => (environmentNameKey(a.name) < environmentNameKey(b.name) ? -1 : 1))

/** Where a secret was found; never the value. */
export type SecretRefusal =
  | { field: 'name' | 'setupScript'; rule: 'value' }
  | { field: 'variables'; variable: string; rule: 'name' | 'value' }

/** The field that does not fit the agent or the providers, and what it may be. */
export interface ConstraintRefusal {
  field: 'provider' | 'model'
  allowed: string[]
}
