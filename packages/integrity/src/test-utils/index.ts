import { openDb, type Db } from '@learnn/shared'
import { applyOperationsMigrations } from '../operations.js'

/** Open a fresh in-memory SQLite DB with the operations schema applied. */
export function openOperationsTestDb(): Db {
  const db = openDb(':memory:')
  applyOperationsMigrations(db)
  return db
}
