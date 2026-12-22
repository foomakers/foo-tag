import { type Readable } from '@learnn/shared'
import { readIfPresent, type Db } from '@learnn/storage-sqlite'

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

/** Skill slots in use by the scheduler. A fresh migrated database has no active slots. */
export function readActiveSkillRuns(db: Db): Readable<number> {
  return readIfPresent(db, 'admission_status', ['active_skills'], () => {
    const row = db.prepare('SELECT active_skills FROM admission_status WHERE id = 1').get() as
      | { active_skills: number }
      | undefined
    return row?.active_skills ?? 0
  })
}

/** Jobs waiting in the admission FIFO queue. Unavailable until the queue table exists. */
export function readQueuedJobs(db: Db, includeStarting = false): Readable<number> {
  return readIfPresent(db, 'queued_jobs', ['seq'], () => {
    const sql = includeStarting
      ? 'SELECT (SELECT COUNT(*) FROM queued_jobs) + (SELECT COUNT(*) FROM starting_jobs) AS n'
      : 'SELECT COUNT(*) AS n FROM queued_jobs'
    return (db.prepare(sql).get() as { n: number }).n
  })
}
