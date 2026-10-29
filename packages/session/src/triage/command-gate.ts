/**
 * Deterministic command gate: `run <skill>: …`, `status`, `skills` are handled
 * by code and must bypass model-based triage (AC-3). A pure predicate, no model
 * call and no side effects — it only decides whether the classifier is skipped.
 */
export function isDeterministicCommand(text: string): boolean {
  const trimmed = text.trim()
  return /^run\s+\S+\s*:/i.test(trimmed) || /^(status|skills)\b/i.test(trimmed)
}
