/**
 * Deterministic `model` / `effort` thread commands. Parsed by code, never the model;
 * parsing only, the allowed values are checked where they are applied.
 */

export type SettingsCommand =
  | { readonly field: 'model' | 'effort'; readonly action: 'show' | 'clear' }
  | { readonly field: 'model' | 'effort'; readonly action: 'set'; readonly value: string }

/** `model [<id>|default]` / `effort [<level>|default]`: at most one argument. */
const GRAMMAR = /^(model|effort)(?:\s+(\S+))?$/i

/** Parse a stripped mention into a settings command, or `null` when it is free text. */
export function parseSettingsCommand(text: string): SettingsCommand | null {
  const match = GRAMMAR.exec(text.trim())
  if (match === null) return null
  const field = match[1]?.toLowerCase() === 'model' ? 'model' : 'effort'
  const arg = match[2]
  if (arg === undefined) return { field, action: 'show' }
  if (arg.toLowerCase() === 'default') return { field, action: 'clear' }
  return { field, action: 'set', value: field === 'effort' ? arg.toLowerCase() : arg }
}
