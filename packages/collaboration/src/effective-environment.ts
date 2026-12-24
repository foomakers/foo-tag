import type { ConstraintRefusal, EnvironmentItem, EnvironmentStore } from '@learnn/shared'
import type { SettingLevel } from './thread-settings.js'

export type EffectiveEnvironment =
  | { level: SettingLevel; environment: EnvironmentItem }
  | { level: SettingLevel; invalid: string; reason: ConstraintRefusal | 'unknown' }

export interface EnvironmentAccess {
  store: Pick<EnvironmentStore, 'listEnvironments' | 'getOrgDefaultEnvironment'>
  /** Why the agent cannot run it now; undefined when it can. */
  check: (environment: EnvironmentItem) => ConstraintRefusal | undefined
}

export interface EnvironmentOption {
  id: string
  name: string
}

/** The effective environment as shown; an unknown one has its id as name. */
export interface EnvironmentView extends EnvironmentOption {
  level: SettingLevel
  valid: boolean
}

/** Thread over channel over org. An invalid choice is reported, never replaced by a lower one. */
export function resolveEffectiveEnvironment({
  thread,
  channel,
  orgDefault,
  environments,
  check,
}: {
  thread?: string | undefined
  channel?: string | undefined
  orgDefault?: string | undefined
  environments: readonly EnvironmentItem[]
  check: (environment: EnvironmentItem) => ConstraintRefusal | undefined
}): EffectiveEnvironment | undefined {
  const chosen = (
    [
      ['thread', thread],
      ['channel', channel],
      ['org', orgDefault],
    ] as const
  ).find(([, id]) => id !== undefined)
  if (!chosen) return undefined
  const [level, id] = chosen as [SettingLevel, string]
  const environment = environments.find(e => e.id === id)
  if (!environment) return { level, invalid: id, reason: 'unknown' }
  const reason = check(environment)
  return reason ? { level, invalid: id, reason } : { level, environment }
}

type Choice = { environmentId?: string | undefined }

export interface EnvironmentChoices {
  /** The ones that can be chosen. */
  options: EnvironmentOption[]
  /** Undefined when no level chose one. */
  effective: (thread: Choice, channel: Choice) => EnvironmentView | undefined
}

/** One read of the stored environments, for any number of threads and channels. */
export async function readEnvironments({
  store,
  check,
}: EnvironmentAccess): Promise<EnvironmentChoices> {
  const [environments, orgDefault] = await Promise.all([
    store.listEnvironments(),
    store.getOrgDefaultEnvironment(),
  ])
  return {
    options: environments.filter(e => !check(e)).map(({ id, name }) => ({ id, name })),
    effective: (thread, channel) => {
      const found = resolveEffectiveEnvironment({
        thread: thread.environmentId,
        channel: channel.environmentId,
        orgDefault,
        environments,
        check,
      })
      if (!found) return undefined
      const valid = 'environment' in found
      const id = valid ? found.environment.id : found.invalid
      const name = environments.find(e => e.id === id)?.name ?? id
      return { level: found.level, id, name, valid }
    },
  }
}
