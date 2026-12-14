import type { RunCapability, RunCapabilityStore } from '@learnn/execution'
import type { JobState, JobStore } from '@learnn/session'

/**
 * Process-local {@link RunCapabilityStore} the composition root composes so a
 * thread `stop` reaches execution's revoke in the deployed service. A capability
 * is valid only while issued; revoking drops the token binding and the grants
 * (fail-closed: a run with no valid capability can take no further action).
 * In-memory because no persistence layer exists yet (#28); state is long-lived
 * for the service's lifetime, which is all stop/resume across thread messages
 * needs.
 */
export class InMemoryRunCapabilityStore implements RunCapabilityStore {
  private readonly capabilities = new Map<
    string,
    { capability: RunCapability; expiry: NodeJS.Timeout }
  >()
  private readonly grants = new Map<string, string[]>()

  /** Register a run's capability and grants (called at run start). */
  issue(capability: RunCapability, grants: readonly string[] = []): void {
    const { runId, expiresAt } = capability
    this.remove(runId)
    const ttl = expiresAt - Date.now()
    if (!Number.isFinite(ttl) || ttl <= 0) return
    const expiry = setTimeout(() => this.remove(runId), ttl).unref()
    this.capabilities.set(runId, { capability, expiry })
    this.grants.set(runId, [...grants])
  }

  private remove(runId: string): void {
    const entry = this.capabilities.get(runId)
    if (entry) clearTimeout(entry.expiry)
    this.capabilities.delete(runId)
    this.grants.delete(runId)
  }

  async revokeCapability(runId: string): Promise<void> {
    this.remove(runId)
  }

  async revokeGrants(runId: string): Promise<void> {
    this.grants.delete(runId)
  }

  async isCapabilityValid(runId: string): Promise<boolean> {
    const entry = this.capabilities.get(runId)
    if (!entry) return false
    if (entry.capability.expiresAt > Date.now()) return true
    this.remove(runId)
    return false
  }
}

/**
 * Process-local {@link JobStore} the composition root composes so `stop`/`resume`
 * block state persists across separate thread messages. In-memory for the same
 * reason as the capability store (no persistence layer yet, #28).
 */
export class InMemoryJobStore implements JobStore {
  private readonly jobs = new Map<string, JobState>()

  get(threadTs: string): JobState | null {
    return this.jobs.get(threadTs) ?? null
  }

  set(threadTs: string, job: JobState): void {
    this.jobs.set(threadTs, job)
  }
}
