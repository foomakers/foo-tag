import { readIfPresent, type Db, type Readable } from '@learnn/shared'

export interface RunCounts {
  readonly active: number
  readonly blocked: number
}

/** Active (`running`) and `blocked` runs. Unavailable until the runs read-model exists. */
export function readRunCounts(db: Db): Readable<RunCounts> {
  return readIfPresent(db, 'runs', ['status'], () => {
    const count = (status: string): number =>
      (db.prepare('SELECT COUNT(*) AS n FROM runs WHERE status = ?').get(status) as { n: number }).n
    return { active: count('running'), blocked: count('blocked') }
  })
}

/** Total budget consumed (`runs.cost_usd`). Unavailable until budget tracking exists. */
export function readBudgetConsumption(db: Db): Readable<number> {
  return readIfPresent(db, 'runs', ['cost_usd'], () => {
    const row = db.prepare('SELECT COALESCE(SUM(cost_usd), 0) AS total FROM runs').get() as {
      total: number
    }
    return row.total
  })
}
