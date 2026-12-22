import type { IntegrityStore } from '@learnn/shared'
import { openOperation } from './operations.js'

export type OnceOutcome<T> =
  | { executed: true; value: T }
  | { executed: false; reason: 'already-done' | 'blocked' }

/**
 * At-most-once external write, keyed by an idempotency key in `operation_keys`.
 * The key is claimed (`started`) before `fn` runs: a done key never re-executes,
 * and a key left `started` (crash mid-write) blocks until `unblockOperation`,
 * since the write may have landed. With `meta.detail` (e.g. a client-assigned id) an `operations` row is
 * written `started` before `fn` and settled after, instead of one row afterwards (OP-04). A thrown `fn` with a definite 4xx `status` (not 408) is a
 * definite rejection: the key is released as `failed`. Any other throw (5xx, 408, none) is an unknown
 * outcome: the key stays `started` (blocked).
 */
export async function runOnce<T>(
  store: IntegrityStore,
  key: string,
  meta: { runId: string; type: string; detail?: string },
  fn: () => Promise<T>,
): Promise<OnceOutcome<T>> {
  const claim = await store.claimKey(key, meta.runId)
  if (claim !== 'claimed') return { executed: false, reason: claim }
  const settle = await openOperation(store, meta)
  try {
    const value = await fn()
    // One atomic write: a crash never leaves a done key without its verified row.
    await store.settleKey(key, 'done', settle('verified'))
    return { executed: true, value }
  } catch (error) {
    // Definite rejection = the server definitively rejected (4xx, not 408); anything else may have landed.
    const status = (error as { status?: unknown } | null)?.status
    if (typeof status === 'number' && status >= 400 && status < 500 && status !== 408)
      await store.settleKey(key, 'failed', settle('failed'))
    throw error
  }
}

/** Admin release of a key stuck `started`; the caller has confirmed the write did not land. */
export function unblockOperation(store: IntegrityStore, key: string): Promise<void> {
  return store.unblockKey(key)
}
