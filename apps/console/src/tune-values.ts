export type Level = 'thread' | 'channel' | 'org'

interface Settings {
  model: { value: string; level: Level }
  /** No value: the provider's own default. */
  effort: { value?: string; level: Level }
  connectors: { value: string[]; level: Level }
}

export interface Allowed {
  models: string[]
  efforts: string[]
  connectors: string[]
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
}

export type SaveOutcome = 'sent' | 'failed' | { allowed: Allowed }

/** The thread's overrides, as the form edits them. */
export function overridesOf({ model, effort, connectors }: Settings): TuneValues {
  return {
    model: model.level === 'thread' ? model.value : null,
    effort: (effort.level === 'thread' && effort.value) || null,
    connectors: connectors.level === 'thread' ? connectors.value : null,
  }
}
