/**
 * Run-capability revocation (execution.md: Security fail-closed, "token revoked
 * on stop"; ADR-003). `session` stops a run by having `execution` revoke the
 * run's capability/token AND its grants before the stop is acknowledged.
 * Revocation is fail-closed: a partial or failed revoke never reports success,
 * so the caller must not acknowledge the stop. It is idempotent and safe when no
 * run is active (an already-revoked or unknown run revokes to the same outcome).
 */

/** A run's execution capability: a local token bound to job/run/generation/expiry. */
export interface RunCapability {
  readonly runId: string
  readonly jobId: string
  readonly generation: number
  readonly token: string
  readonly expiresAt: number
}

/**
 * The run-capability store `execution` owns and `session` drives through the
 * contract to revoke a run. `session` never touches capability or grant tables
 * directly — it calls these operations only.
 */
export interface RunCapabilityStore {
  /** Invalidate the run's token binding. Fail-closed: rejects if it cannot complete. */
  revokeCapability(runId: string): Promise<void>
  /** Remove every grant assigned to the run. Fail-closed: rejects if it cannot complete. */
  revokeGrants(runId: string): Promise<void>
  /** Whether the run still holds a valid, usable capability (post-revoke must be false). */
  isCapabilityValid(runId: string): Promise<boolean>
}

/**
 * Outcome of a revoke-run operation. Fail-closed: `revoked` is true ONLY when the
 * token binding and every grant are gone and the capability is no longer valid.
 */
export interface RevokeOutcome {
  readonly runId: string
  readonly revoked: boolean
  /** Why revocation could not complete; present only when `revoked` is false. */
  readonly reason?: string
}

/**
 * Revoke a run's capability/token and its grants, fail-closed. Revocation is
 * verified: even if the store's calls return without error, success is reported
 * only when the capability is no longer valid, so no post-revoke agent action is
 * possible. Idempotent and safe when no run is active.
 */
export async function revokeRun(runId: string, store: RunCapabilityStore): Promise<RevokeOutcome> {
  try {
    await store.revokeCapability(runId)
    await store.revokeGrants(runId)
    if (await store.isCapabilityValid(runId)) {
      return { runId, revoked: false, reason: 'capability still valid after revoke' }
    }
    return { runId, revoked: true }
  } catch (error) {
    return {
      runId,
      revoked: false,
      reason: error instanceof Error ? error.message : String(error),
    }
  }
}
