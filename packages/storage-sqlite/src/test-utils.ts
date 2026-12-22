import { openDb, type Db } from './open.js'

/** Open a fresh in-memory SQLite database with the production schema applied. */
export function openTestDb(): Db {
  return openDb(':memory:')
}
