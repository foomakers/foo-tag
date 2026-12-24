import type { ConstraintRefusal, EnvironmentItem } from '@learnn/shared'
import type { SettingLevel } from './thread-settings.js'

export type EffectiveEnvironment =
  | { level: SettingLevel; environment: EnvironmentItem }
  | { level: SettingLevel; invalid: string; reason: ConstraintRefusal | 'unknown' }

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
