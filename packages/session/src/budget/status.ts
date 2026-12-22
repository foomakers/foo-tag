import type { LimitScope } from './arithmetic.js'
import { getLimits } from './config.js'
import { dayKey } from './reset.js'
import { readIfPresent, type Db } from '@learnn/storage-sqlite'

export interface BudgetStatus {
  readonly used: Readonly<Record<LimitScope, number>>
  readonly limits: Readonly<Partial<Record<LimitScope, number>>>
  readonly blocks: readonly { readonly scope: string; readonly reason: string }[]
}

function activeBlocks(db: Db, day: string): BudgetStatus['blocks'] {
  return db
    .prepare(
      `SELECT scope, reason FROM blocks
       WHERE type = 'budget' AND day = ? AND cleared_at IS NULL ORDER BY id`,
    )
    .all(day) as BudgetStatus['blocks']
}

/** Operators see all runs and jobs, but only today's daily total and blocks. */
export function readBudgetLedger(db: Db, now = new Date()) {
  return readIfPresent(db, 'budget_ledger', ['scope', 'key', 'spent_micro'], () => {
    const day = dayKey(now)
    const usage = db
      .prepare(
        `SELECT scope, key, spent_micro AS used FROM budget_ledger
         WHERE scope != 'day' OR key = ? ORDER BY scope DESC, key`,
      )
      .all(day) as { scope: LimitScope; key: string; used: number }[]
    if (!usage.some(row => row.scope === 'day')) usage.push({ scope: 'day', key: day, used: 0 })
    return { usage, limits: getLimits(db), blocks: activeBlocks(db, day) }
  })
}

/** Read-only projection for a specific run and job. */
export function budgetStatus(
  db: Db,
  ctx: { runId: string; jobId: string; now: Date },
): BudgetStatus {
  const keys = { run: ctx.runId, job: ctx.jobId, day: dayKey(ctx.now) }
  const get = db.prepare('SELECT spent_micro AS s FROM budget_ledger WHERE scope = ? AND key = ?')
  const used = (scope: LimitScope): number =>
    (get.get(scope, keys[scope]) as { s: number } | undefined)?.s ?? 0
  return {
    used: { run: used('run'), job: used('job'), day: used('day') },
    limits: getLimits(db),
    blocks: activeBlocks(db, keys.day),
  }
}

/** A status command is free. Show the last billed event in this thread. */
export function threadBudgetStatus(db: Db, jobId: string, model: string): BudgetStatus {
  const prefix = `${jobId}/`
  const runId = db
    .prepare(
      `SELECT key FROM budget_ledger WHERE scope = 'run' AND instr(key, ?) = 1
       ORDER BY rowid DESC LIMIT 1`,
    )
    .pluck()
    .get(prefix) as string | undefined
  const now = new Date()
  const status = budgetStatus(db, { runId: runId ?? prefix, jobId, now })
  const scopes = [`model:${model}`, `job:${jobId}`, `day:${dayKey(now)}`]
  return {
    ...status,
    blocks: status.blocks.filter(
      ({ scope }) => scopes.includes(scope) || scope.startsWith(`run:${prefix}`),
    ),
  }
}
