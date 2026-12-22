import { runOnce } from '@learnn/integrity'
import type { IntegrityStore } from '@learnn/shared'
import type { RunRequest } from './request.js'

/** At-most-once claim of a run request (ADR-004): true for the one caller that may run it. */
export async function claimRun(store: IntegrityStore, request: RunRequest): Promise<boolean> {
  const out = await runOnce(
    store,
    `runner.run:${request.id}`,
    { runId: request.id, type: 'runner.claim' },
    async () => undefined,
  )
  return out.executed
}
