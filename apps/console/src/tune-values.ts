import type { Notice } from './page'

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

/** `null` is the channel default, `''` none. */
type RepositoryChoice = string | null

export interface Repository {
  value: RepositoryChoice
  defaultRepo?: string
  allowed: string[]
  /** The sandbox exists: the thread keeps `value`. */
  locked: boolean
}

export interface Allowed {
  models: string[]
  efforts: string[]
  connectors: string[]
  /** Models that take no effort. */
  withoutEffort: string[]
  /** Only when the repository is what was refused. */
  repos?: string[]
  environments: EnvironmentOption[]
}

/** What the thread's sandbox fixed. With `model`, its effort too: `null` is the provider's own. */
export interface SandboxLock {
  agent: 'pi' | 'managed-agents' | 'claude-code'
  environment: string
  model?: string
  effort?: string | null
}

export interface TuneView {
  settings: Settings
  /** What each field falls back to without the thread's override. */
  defaults: Settings
  allowed: Allowed
  /** Absent when the thread has none to choose. */
  repository?: Repository
  /** Once a sandbox exists. */
  locked?: SandboxLock
}

/** What a save asks for; `null` is the default. */
export interface TuneValues {
  model: string | null
  effort: string | null
  connectors: string[] | null
  /** Absent when there is none to choose. */
  repo?: RepositoryChoice
  environmentId: string | null
}

export type SaveOutcome =
  | 'sent'
  | 'failed'
  | { allowed: Allowed }
  | { notice: Notice }
  | { locked: SandboxLock }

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
