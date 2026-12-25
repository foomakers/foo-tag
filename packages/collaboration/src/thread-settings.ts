import {
  efforts,
  tuneValuesSchema,
  type Effort,
  type ThreadSettings,
  type TuneValues,
} from '@learnn/shared'
import type { EnvironmentOption } from './effective-environment.js'

export type SettingLevel = 'thread' | 'channel' | 'org'

export interface Resolved<T> {
  value: T
  level: SettingLevel
}

export interface EffectiveSettings {
  model: Resolved<string>
  /** No value: the provider's own default. */
  effort: Resolved<Effort | undefined>
  /** No org level: without an override or a channel default, all enabled for the channel. */
  connectors: Resolved<string[]>
}

/** What a thread of one channel may use, and the org defaults. */
export interface TuneScope {
  models: readonly string[]
  /** Connectors enabled for the channel. */
  connectors: readonly string[]
  org: { model: string; effort?: Effort | undefined }
  /** The models of `models` that take no effort: a chosen one is kept, not sent. */
  withoutEffort: readonly string[]
}

export interface TuneAllowedValues {
  models: readonly string[]
  efforts: readonly Effort[]
  connectors: readonly string[]
  withoutEffort: readonly string[]
  environments: readonly EnvironmentOption[]
}

/** The enabled Connectors a selection keeps; no selection keeps all. */
export const selectConnectors = (
  enabled: readonly string[],
  selected: readonly string[] | undefined,
): string[] => enabled.filter(id => !selected || selected.includes(id))

function pick<T>(thread: T | undefined, channel: T | undefined, org: T): Resolved<T> {
  if (thread !== undefined) return { value: thread, level: 'thread' }
  if (channel !== undefined) return { value: channel, level: 'channel' }
  return { value: org, level: 'org' }
}

/** Per field, the first level with a value: thread, channel, org. */
export function resolveThreadSettings(
  thread: ThreadSettings,
  channel: ThreadSettings,
  { connectors, org }: TuneScope,
): EffectiveSettings {
  return {
    model: pick(thread.model, channel.model, org.model),
    effort: pick<Effort | undefined>(thread.effort, channel.effort, org.effort),
    connectors: {
      value: selectConnectors(connectors, thread.connectors ?? channel.connectors),
      level: thread.connectors ? 'thread' : 'channel',
    },
  }
}

export const allowedValues = (
  { models, connectors, withoutEffort }: TuneScope,
  environments: readonly EnvironmentOption[],
): TuneAllowedValues => ({
  models,
  efforts,
  connectors,
  withoutEffort,
  environments,
})

/** The values when every one is allowed in `scope`, else what is. */
export function validateTuneValues(
  input: unknown,
  scope: TuneScope,
  environments: readonly EnvironmentOption[],
): { ok: true; values: TuneValues } | { ok: false; allowed: TuneAllowedValues } {
  const { data } = tuneValuesSchema.safeParse(input)
  if (
    !data ||
    (data.model !== null && !scope.models.includes(data.model)) ||
    data.connectors?.some(id => !scope.connectors.includes(id)) ||
    (data.environmentId !== null && !environments.some(e => e.id === data.environmentId))
  )
    return { ok: false, allowed: allowedValues(scope, environments) }
  const connectors = data.connectors && selectConnectors(scope.connectors, data.connectors)
  return { ok: true, values: { ...data, connectors } }
}
