import type { RunCapability, RunCapabilityStore } from '../run-capability.js'

/**
 * In-memory {@link RunCapabilityStore} fake for contract and integration tests.
 * Holds capabilities and grants per run; revoking invalidates the token binding
 * and drops the grants. A per-run failure can be injected to exercise the
 * fail-closed path (a revoke that cannot complete must not report success).
 */
export class InMemoryRunCapabilityStore implements RunCapabilityStore {
  private readonly capabilities = new Map<string, RunCapability>()
  private readonly grants = new Map<string, string[]>()
  private readonly failRuns = new Set<string>()

  /** Issue a capability and grants for a run (as happens on run start). */
  issue(capability: RunCapability, grants: readonly string[] = []): void {
    this.capabilities.set(capability.runId, capability)
    this.grants.set(capability.runId, [...grants])
  }

  /** Force the next capability-revocation for a run to fail (fail-closed test). */
  failRevocation(runId: string): void {
    this.failRuns.add(runId)
  }

  /** Grants still assigned to a run (empty once revoked). */
  grantsFor(runId: string): readonly string[] {
    return this.grants.get(runId) ?? []
  }

  async revokeCapability(runId: string): Promise<void> {
    if (this.failRuns.has(runId)) {
      throw new Error(`capability revocation failed for run ${runId}`)
    }
    this.capabilities.delete(runId)
  }

  async revokeGrants(runId: string): Promise<void> {
    this.grants.set(runId, [])
  }

  async isCapabilityValid(runId: string): Promise<boolean> {
    return this.capabilities.has(runId)
  }
}
