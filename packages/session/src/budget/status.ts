import type { Db } from '@learnn/shared'
import type { LimitScope } from './arithmetic.js'
import { getLimits } from './config.js'
import { dayKey } from './reset.js'

export interface BudgetStatus {
  readonly used: Readonly<Record<LimitScope, number>>
  readonly limits: Readonly<Partial<Record<LimitScope, number>>>
  readonly blocks: readonly { readonly scope: string; readonly reason: string }[]
}

/** Read-only projection for `agent status`: used per run/job/day plus active budget blocks. */
export function budgetStatus(
  db: Db,
  ctx: { runId: string; jobId: string; now: Date },
): BudgetStatus {
  const keys = { run: ctx.runId, job: ctx.jobId, day: dayKey(ctx.now) }
  const get = db.prepare('SELECT spent_micro AS s FROM budget_ledger WHERE scope = ? AND key = ?')
  const used = (scope: LimitScope): number =>
    (get.get(scope, keys[scope]) as { s: number } | undefined)?.s ?? 0
  const blocks = db
    .prepare(
      `SELECT scope, reason FROM blocks WHERE type = 'budget' AND cleared_at IS NULL ORDER BY id`,
    )
    .all() as { scope: string; reason: string }[]
  return {
    used: { run: used('run'), job: used('job'), day: used('day') },
    limits: getLimits(db),
    blocks,
  }
}
