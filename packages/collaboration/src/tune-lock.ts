import {
  lockedFields,
  tuneValuesSchema,
  type AgentId,
  type Effort,
  type EnvironmentItem,
  type ThreadSettings,
  type TuneValues,
} from '@learnn/shared'

/** What the thread's sandbox fixed. With `model`, its effort too: `null` is the provider's own. */
export interface SandboxLockView {
  agent: AgentId
  /** Its name. */
  environment: string
  model?: string
  effort?: Effort | null
}

type Named = Pick<EnvironmentItem, 'id' | 'name'>

/** Undefined while the thread has no sandbox started from an environment. */
export function sandboxLock(
  { lockedAgent: agent, environmentId = '', model, effort }: ThreadSettings,
  environments: readonly Named[],
): SandboxLockView | undefined {
  if (!agent) return undefined
  const environment = environments.find(e => e.id === environmentId)?.name ?? environmentId
  const fixed = lockedFields(agent).includes('model') && model !== undefined
  return { agent, environment, ...(fixed && { model, effort: effort ?? null }) }
}

const fieldsOf = (saved: ThreadSettings) => lockedFields(saved.lockedAgent)

/** Whether the save would change a locked field; one repeating its value is fine. */
export function changesLocked(saved: ThreadSettings, input: unknown): boolean {
  const { data } = tuneValuesSchema.safeParse(input)
  return !!data && fieldsOf(saved).some(field => (data[field] ?? undefined) !== saved[field])
}

/** The values with every locked field at its default, so that only the free ones are checked. */
export const freeValues = (saved: ThreadSettings, input: unknown): unknown =>
  typeof input === 'object' && input !== null
    ? { ...input, ...Object.fromEntries(fieldsOf(saved).map(field => [field, null])) }
    : input

/** The locked fields as saved. */
export const lockedValues = (
  saved: ThreadSettings,
): Pick<TuneValues, 'environmentId' | 'model' | 'effort'> =>
  Object.fromEntries(fieldsOf(saved).map(field => [field, saved[field] ?? null])) as never

/** The patch without the locked fields: the store refuses any write that names one. */
export function withoutLocked<T extends object>(saved: ThreadSettings, patch: T): Partial<T> {
  const locked: readonly string[] = fieldsOf(saved)
  return Object.fromEntries(
    Object.entries(patch).filter(([field]) => !locked.includes(field)),
  ) as Partial<T>
}
