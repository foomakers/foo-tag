import { parseRestoreCommand, parseSettingsCommand } from '@learnn/collaboration'

/**
 * Deterministic command gate: `run <skill>: …`, `status`, `skills`, `redo: …`,
 * `close`, `reopen`, `model`, `effort` are handled by code and must bypass model-based triage. A
 * pure predicate, no model call and no side effects — it only decides whether
 * the classifier is skipped. Keep aligned with collaboration's grammars.
 */
export function isDeterministicCommand(text: string): boolean {
  const trimmed = text.trim()
  return (
    /^run\s+\S+\s*:/i.test(trimmed) ||
    /^redo\s*:/i.test(trimmed) ||
    /^(status|skills|close|reopen)$/i.test(trimmed) ||
    parseRestoreCommand(trimmed) !== null ||
    parseSettingsCommand(trimmed) !== null
  )
}
