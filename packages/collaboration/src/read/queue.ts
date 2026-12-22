import { type Readable } from '@learnn/shared'
import { readIfPresent, type Db } from '@learnn/storage-sqlite'

/** Queue depth: inputs registered but not yet processed. Read-only. */
export function readQueueDepth(db: Db): Readable<number> {
  return readIfPresent(db, 'inputs', ['processed'], () => {
    const row = db.prepare('SELECT COUNT(*) AS n FROM inputs WHERE processed = 0').get() as {
      n: number
    }
    return row.n
  })
}
