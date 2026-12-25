export type Level = 'thread' | 'channel' | 'org'

export interface EnvironmentOption {
  id: string
  name: string
}

export interface EnvironmentView extends EnvironmentOption {
  level: Level
  valid: boolean
}

interface Settings {
  model: { value: string; level: Level }
  /** No value: the provider's own default. */
  effort: { value?: string; level: Level }
  connectors: { value: string[]; level: Level }
  /** Absent: no level chose one. */
  environment?: EnvironmentView
}

export interface Allowed {
  models: string[]
  efforts: string[]
  connectors: string[]
  /** Models that take no effort. */
  withoutEffort: string[]
  environments: EnvironmentOption[]
}

export interface TuneView {
  settings: Settings
  /** What each field falls back to without the thread's override. */
  defaults: Settings
  allowed: Allowed
}

/** What a save asks for; `null` is the default. */
export interface TuneValues {
  model: string | null
  effort: string | null
  connectors: string[] | null
  environmentId: string | null
}

export type SaveOutcome = 'sent' | 'failed' | { allowed: Allowed }

/** A refused save narrows what is allowed: a Connector no longer shown is not sent again. */
export const withShownConnectors = (values: TuneValues, allowed: Allowed): TuneValues => ({
  ...values,
  connectors: values.connectors?.filter(id => allowed.connectors.includes(id)) ?? null,
})

/** The thread's overrides, as the form edits them. */
export function overridesOf({ model, effort, connectors, environment }: Settings): TuneValues {
  return {
    model: model.level === 'thread' ? model.value : null,
    effort: (effort.level === 'thread' && effort.value) || null,
    connectors: connectors.level === 'thread' ? connectors.value : null,
    environmentId: environment?.level === 'thread' ? environment.id : null,
  }
}
