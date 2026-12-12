import { readIfPresent, type Db, type Readable } from '@learnn/shared'

/** Operations left in the `uncertain` state. */
export function readUncertainOperations(db: Db): Readable<number> {
  return readIfPresent(db, 'operations', ['status'], () => {
    const row = db
      .prepare(`SELECT COUNT(*) AS n FROM operations WHERE status = 'uncertain'`)
      .get() as { n: number }
    return row.n
  })
}

/** Age in ms of the newest backup record (`backups.created_at`); `null` when none yet. */
export function readLastBackupAgeMs(db: Db, now: Date = new Date()): Readable<number | null> {
  return readIfPresent(db, 'backups', ['created_at'], () => {
    const row = db.prepare('SELECT MAX(created_at) AS at FROM backups').get() as {
      at: string | null
    }
    if (row.at === null) return null
    // SQLite datetime('now') is UTC without a zone marker.
    const iso = /[zZ]|[+-]\d\d:?\d\d$/.test(row.at) ? row.at : `${row.at.replace(' ', 'T')}Z`
    return now.getTime() - Date.parse(iso)
  })
}
