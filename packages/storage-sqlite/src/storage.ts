import type { StorageHandle } from '@learnn/shared'
import { collaborationStore } from './collaboration.js'
import { integrityStore } from './integrity.js'
import { runIntegrityMigrations } from './integrity-schema.js'
import { openDb, type Db } from './open.js'
import { sessionStore } from './session.js'

/** SQLite adapter instance: the ports plus the underlying handle for composition roots. */
export interface SqliteStorage extends StorageHandle {
  readonly db: Db
}

/** Open the SQLite adapter at `path` (default `:memory:`) with the production schema applied. */
export function openSqliteStorage(path = ':memory:'): SqliteStorage {
  const db = openDb(path)
  runIntegrityMigrations(db)
  return {
    db,
    ports: {
      integrity: integrityStore(db),
      session: sessionStore(db),
      collaboration: collaborationStore(db),
    },
    close: async () => {
      if (db.open) db.close()
    },
  }
}
