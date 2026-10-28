// Fail-closed guards for release and deploy. Pure functions over RepoState and the
// prerequisite result, so every refusal branch is unit-tested (ADR-002: refuse an
// unsafe release/deploy; the service must only ship from a clean, tagged main).

import type { PreflightResult, PrereqResult, RepoState } from './types.js'

export const MAIN_BRANCH = 'main'

function fail(failures: readonly string[]): PreflightResult {
  return { ok: failures.length === 0, failures }
}

/** Release runs only from a clean `main`; a dirty tree or another branch is refused. */
export function releasePreflight(state: RepoState): PreflightResult {
  const failures: string[] = []
  if (state.branch !== MAIN_BRANCH)
    failures.push(
      `refused: release must run on "${MAIN_BRANCH}", current branch is "${state.branch}"`,
    )
  if (!state.clean)
    failures.push('refused: working tree is dirty; commit or stash before releasing')
  return fail(failures)
}

/**
 * Deploy runs only from a clean, tagged commit with the configured provider's
 * prerequisites present; any missing condition is a fail-closed refusal.
 */
export function deployPreflight(state: RepoState, prereq: PrereqResult): PreflightResult {
  const failures: string[] = []
  if (!state.clean) failures.push('refused: working tree is dirty; deploy only a clean checkout')
  if (state.tagsAtHead.length === 0)
    failures.push('refused: HEAD is not a tagged commit; deploy a released tag')
  for (const name of prereq.missing)
    failures.push(`refused: missing host prerequisite for "${prereq.provider}": ${name}`)
  return fail(failures)
}
