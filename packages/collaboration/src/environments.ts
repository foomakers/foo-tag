import { randomUUID } from 'node:crypto'
import {
  efforts,
  environmentItemSchema,
  type AgentId,
  type ConstraintRefusal,
  type Effort,
  type EnvironmentItem,
  type EnvironmentStore,
  type ProviderId,
  type SecretRefusal,
} from '@learnn/shared'
import type { EnvironmentCheck } from './effective-environment.js'
import { can } from './roles.js'

export interface EnvironmentRules {
  check: EnvironmentCheck
  /** What each available agent can use now. */
  agents: Partial<Record<AgentId, { provider: ProviderId; models: string[] }[]>>
}

export interface EnvironmentsDeps {
  roles: Parameters<typeof can>[0]
  store: Omit<EnvironmentStore, 'applyEnvironmentSeed'>
  /** Asked on every use: the console changes providers at any time. */
  rules: () => Promise<EnvironmentRules>
  findSecret: (environment: EnvironmentItem) => SecretRefusal | undefined
  logger: { info(entry: object, message: string): void }
}

export interface EnvironmentList {
  environments: (EnvironmentItem & {
    orgDefault: boolean
    /** Why it can no longer be used. */
    invalid?: ConstraintRefusal | undefined
  })[]
  agents: EnvironmentRules['agents']
  efforts: Effort[]
  editable: boolean
}

/** A refusal names the field, never its value. */
export type EnvironmentOutcome =
  | { status: 'saved'; id: string }
  | { status: 'org-admin-required' | 'unknown' | 'name-taken' }
  | { status: 'invalid'; field?: string | undefined; index?: number | undefined }
  | { status: 'secret'; refusal: SecretRefusal }
  | { status: 'not-allowed'; refusal: ConstraintRefusal }

const mayEdit = (deps: EnvironmentsDeps, actorId: string) =>
  can(deps.roles, actorId, { action: 'org-defaults' })

/** Every environment, for anyone signed in. */
export async function listEnvironments(
  deps: EnvironmentsDeps,
  actorId: string,
): Promise<EnvironmentList> {
  const [environments, orgDefault, editable, { check, agents }] = await Promise.all([
    deps.store.listEnvironments(),
    deps.store.getOrgDefaultEnvironment(),
    mayEdit(deps, actorId),
    deps.rules(),
  ])
  return {
    environments: environments.map(e => ({
      ...e,
      orgDefault: e.id === orgDefault,
      invalid: check(e),
    })),
    agents,
    efforts: [...efforts],
    editable,
  }
}

type Parsed = ReturnType<typeof environmentItemSchema.safeParse>

/** The first schema issue; an unknown key is the field. */
function invalid({ issues: [issue] }: NonNullable<Parsed['error']>): EnvironmentOutcome {
  const path = issue?.path ?? []
  const [field] = path
  const key = field ?? (issue?.code === 'unrecognized_keys' ? issue.keys[0] : undefined)
  return {
    status: 'invalid',
    field: key === undefined ? undefined : String(key),
    index: path.find(part => typeof part === 'number'),
  }
}

const isNew = (input: unknown): input is object =>
  typeof input === 'object' && input !== null && !('id' in input)

/** Without an `id` creates, with no network unless asked; else replaces the whole environment. */
export async function saveEnvironment(
  deps: EnvironmentsDeps,
  actorId: string,
  input: unknown,
): Promise<EnvironmentOutcome> {
  const { store, rules, findSecret, logger } = deps
  if (!(await mayEdit(deps, actorId))) return { status: 'org-admin-required' }
  const item = isNew(input) ? { network: { level: 'none' }, ...input, id: randomUUID() } : input
  const parsed = environmentItemSchema.safeParse(item)
  if (!parsed.success) return invalid(parsed.error)
  const environment = parsed.data
  if (environment.agent === 'claude-code') delete environment.network
  const { id } = environment
  if (!isNew(input) && !(await store.getEnvironment(id))) return { status: 'unknown' }
  const secret = findSecret(environment)
  if (secret) return { status: 'secret', refusal: secret }
  const refusal = (await rules()).check(environment)
  if (refusal) return { status: 'not-allowed', refusal }
  if (!(await store.putEnvironment(environment))) return { status: 'name-taken' }
  logger.info({ actor: actorId, environment: id }, 'environment saved')
  return { status: 'saved', id }
}

export async function setOrgDefault(
  deps: EnvironmentsDeps,
  actorId: string,
  id: unknown,
): Promise<EnvironmentOutcome> {
  const { store, rules, logger } = deps
  if (!(await mayEdit(deps, actorId))) return { status: 'org-admin-required' }
  const environment = typeof id === 'string' ? await store.getEnvironment(id) : undefined
  if (!environment) return { status: 'unknown' }
  const refusal = (await rules()).check(environment)
  if (refusal) return { status: 'not-allowed', refusal }
  if (!(await store.setOrgDefaultEnvironment(environment.id))) return { status: 'unknown' }
  logger.info({ actor: actorId, environment: environment.id }, 'org default environment saved')
  return { status: 'saved', id: environment.id }
}
