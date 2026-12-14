import type { Db } from '@learnn/shared'
import { recordOperation, settleOperation } from './operations.js'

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
  db: Db,
  key: string,
  meta: { runId: string; type: string; detail?: string },
  fn: () => Promise<T>,
): Promise<OnceOutcome<T>> {
  const claim = db.transaction((): OnceOutcome<never> | undefined => {
    const row = db.prepare(`SELECT status FROM operation_keys WHERE key = ?`).get(key) as
      | { status: string }
      | undefined
    if (row?.status === 'done') return { executed: false, reason: 'already-done' }
    if (row?.status === 'started') return { executed: false, reason: 'blocked' }
    db.prepare(
      `INSERT INTO operation_keys (key, run_id, status) VALUES (?, ?, 'started')
       ON CONFLICT(key) DO UPDATE SET status = 'started', run_id = excluded.run_id, updated_at = datetime('now')`,
    ).run(key, meta.runId)
    return undefined
  })
  const refused = claim()
  if (refused) return refused
  const pre =
    meta.detail === undefined
      ? undefined
      : recordOperation(db, { runId: meta.runId, type: meta.type, status: 'started', detail: meta.detail })
  const settle = (status: 'verified' | 'failed') =>
    pre === undefined
      ? recordOperation(db, { runId: meta.runId, type: meta.type, status })
      : settleOperation(db, pre, status)
  try {
    const value = await fn()
    db.prepare(
      `UPDATE operation_keys SET status = 'done', updated_at = datetime('now') WHERE key = ?`,
    ).run(key)
    settle('verified')
    return { executed: true, value }
  } catch (error) {
    // Definite rejection = the server definitively rejected (4xx, not 408); anything else may have landed.
    const status = (error as { status?: unknown } | null)?.status
    if (typeof status === 'number' && status >= 400 && status < 500 && status !== 408) {
      db.prepare(
        `UPDATE operation_keys SET status = 'failed', updated_at = datetime('now') WHERE key = ?`,
      ).run(key)
    }
    settle('failed')
    throw error
  }
}

/** Admin release of a key stuck `started`; the caller has confirmed the write did not land. */
export function unblockOperation(db: Db, key: string): void {
  db.prepare(
    `UPDATE operation_keys SET status = 'failed' WHERE key = ? AND status = 'started'`,
  ).run(key)
}
