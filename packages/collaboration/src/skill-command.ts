/**
 * Deterministic `run`/`skills` command handling (AC-1 parse, AC-3). The grammar
 * is parsed by code, never by the model: there is no triage and no ambiguity
 * resolution here — a name either matches the validated runnable set exactly or
 * it is unavailable.
 */

/** A parsed skill command. `run` carries the resolved-against name and input. */
export type SkillCommand =
  | { readonly kind: 'run'; readonly skill: string; readonly input: string }
  | { readonly kind: 'list' }
  | { readonly kind: 'status' }

/** `run <skill>: <input>` — skill name, then everything after the first colon. */
const RUN_GRAMMAR = /^run\s+(\S+)\s*:([\s\S]*)$/i
const LIST_GRAMMAR = /^skills$/i
const STATUS_GRAMMAR = /^status$/i

/**
 * Parse a stripped mention into a skill command, or `null` when it is not one.
 * Empty input after the colon is valid — the skill runs with no initial input
 * (empty-input edge).
 */
export function parseSkillCommand(text: string): SkillCommand | null {
  const trimmed = text.trim()
  if (LIST_GRAMMAR.test(trimmed)) return { kind: 'list' }
  if (STATUS_GRAMMAR.test(trimmed)) return { kind: 'status' }
  const run = RUN_GRAMMAR.exec(trimmed)
  if (run !== null) {
    const skill = run[1] ?? ''
    const input = (run[2] ?? '').trim()
    return { kind: 'run', skill, input }
  }
  return null
}

/** The minimal shape the resolver needs — it stays decoupled from execution. */
export interface RunnableLike {
  readonly name: string
}

/**
 * Resolve a run command's skill name against the validated runnable set. An
 * exact match returns the skill; an unknown or invalid name returns `null`, and
 * the caller tells the user it is unavailable — nothing runs (AC-3).
 */
export function resolveRun<S extends RunnableLike>(runnable: readonly S[], name: string): S | null {
  return runnable.find(skill => skill.name === name) ?? null
}
