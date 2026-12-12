import { readIfPresent, type Db } from '@learnn/shared'

/** Only new, confirmed updates from the refinement writer (#29) qualify. */
export function observeRefinement(db: Db) {
  const table = 'external_operations'
  const start = readIfPresent(db, table, ['id'], () =>
    db.prepare('SELECT coalesce(max(id), 0) FROM external_operations').pluck().get(),
  )
  return (key: string, target: string, number: number, url: string): boolean => {
    if (!start.available) return false
    const receipt = readIfPresent(db, table, ['result'], () =>
      db
        .prepare(
          `SELECT 1 FROM external_operations
        WHERE id > ? AND connector = 'github' AND operation = 'updateIssue'
          AND state = 'succeeded' AND idempotency_key = ? AND target = ?
          AND json_extract(result, '$.number') = ? AND json_extract(result, '$.url') = ?`,
        )
        .get(start.value, key, target, number, url),
    )
    return receipt.available && Boolean(receipt.value)
  }
}
