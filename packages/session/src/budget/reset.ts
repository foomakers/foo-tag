import { type Db } from '@learnn/storage-sqlite'

const romeDay = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'Europe/Rome',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
})

/** Calendar day (YYYY-MM-DD) of an instant in Europe/Rome — DST-safe via the platform tz database. */
export function dayKey(at: Date): string {
  return romeDay.format(at)
}

/**
 * Clear active `budget` blocks placed on an earlier Europe/Rome day. Every other
 * block type is untouched. Returns the number of blocks cleared.
 */
export function sweepBudgetBlocks(db: Db, now: Date): number {
  return db
    .prepare(
      `UPDATE blocks SET cleared_at = ?
       WHERE type = 'budget' AND cleared_at IS NULL AND day < ?`,
    )
    .run(now.toISOString(), dayKey(now)).changes
}
