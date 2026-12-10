import type { Check, CommandResult } from './check.js'

/** One line per check: `PASS|FAIL name: detail`. */
export function renderChecks(checks: readonly Check[]): string {
  return checks.map(c => `${c.ok ? 'PASS' : 'FAIL'} ${c.name}: ${c.detail}`).join('\n')
}

/** 0 when every check passed, 1 otherwise. */
export function exitCode(checks: readonly Check[]): number {
  return checks.every(c => c.ok) ? 0 : 1
}

/** Render the checks and apply the exit-code contract. */
export function runChecks(checks: readonly Check[]): CommandResult {
  return { output: renderChecks(checks), code: exitCode(checks) }
}
