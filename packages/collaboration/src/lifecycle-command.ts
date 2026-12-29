/**
 * Deterministic `redo`/`close`/`reopen`/`close refusal` commands. Parsed by code,
 * never the model, and authorized downstream by user ID — parsing only.
 */

export type LifecycleCommand =
  | { readonly kind: 'redo'; readonly input: string }
  | { readonly kind: 'close' }
  | { readonly kind: 'reopen' }
  | { readonly kind: 'close-refusal'; readonly declaration: string }

/** `redo: <text>` — everything after the first colon; empty text is valid. */
const REDO_GRAMMAR = /^redo\s*:([\s\S]*)$/i

/** `close refusal: <declaration>` — a missing declaration parses as empty. */
const CLOSE_REFUSAL_GRAMMAR = /^close\s+refusal\s*(?::([\s\S]*))?$/i

/** Parse a stripped mention into a lifecycle command, or `null` when it is not one. */
export function parseLifecycleCommand(text: string): LifecycleCommand | null {
  const trimmed = text.trim()
  const redo = REDO_GRAMMAR.exec(trimmed)
  if (redo !== null) return { kind: 'redo', input: (redo[1] ?? '').trim() }
  const refusal = CLOSE_REFUSAL_GRAMMAR.exec(trimmed)
  if (refusal !== null) return { kind: 'close-refusal', declaration: (refusal[1] ?? '').trim() }
  if (/^close$/i.test(trimmed)) return { kind: 'close' }
  if (/^reopen$/i.test(trimmed)) return { kind: 'reopen' }
  return null
}

/** Option labels of the `close` confirmation button and its question action. */
export const CLOSE_ACTION = 'close'
export const CLOSE_CONFIRM = 'Close job'
export const CLOSE_CANCEL = 'Cancel'
