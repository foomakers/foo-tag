import type { ConstraintRefusal, EnvironmentItem, EnvironmentStore } from '@learnn/shared'
import type { SettingLevel } from './thread-settings.js'

export type EffectiveEnvironment =
  | { level: SettingLevel; environment: EnvironmentItem }
  | { level: SettingLevel; invalid: string; reason: ConstraintRefusal | 'unknown' }

/** Why the agent cannot run it now; undefined when it can. */
export type EnvironmentCheck = (environment: EnvironmentItem) => ConstraintRefusal | undefined

export interface EnvironmentAccess {
  store: Pick<EnvironmentStore, 'listEnvironments' | 'getOrgDefaultEnvironment'>
  /** Asked on every use: the console changes providers at any time. */
  rules: () => Promise<{ check: EnvironmentCheck }>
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
  check: EnvironmentCheck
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
  /** Every stored one: a thread may be locked on one that can no longer be chosen. */
  all: EnvironmentOption[]
  /** The ones that can be chosen. */
  options: EnvironmentOption[]
  /** Undefined when no level chose one. */
  effective: (thread: Choice, channel: Choice) => EnvironmentView | undefined
}

/** One read of the stored environments, for any number of threads and channels. */
export async function readEnvironments({
  store,
  rules,
}: EnvironmentAccess): Promise<EnvironmentChoices> {
  const [environments, orgDefault, { check }] = await Promise.all([
    store.listEnvironments(),
    store.getOrgDefaultEnvironment(),
    rules(),
  ])
  return {
    all: environments.map(({ id, name }) => ({ id, name })),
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
