import type { StorageHandle, StoragePorts } from '@learnn/shared'
import { collaborationStore } from './collaboration.js'
import { CONFIG_MIGRATIONS, configStore } from './config.js'
import { connectorsStore } from './connectors.js'
import { executionStore } from './execution.js'
import { integrityStore } from './integrity.js'
import { runIntegrityMigrations } from './integrity-schema.js'
import { openDb, type Db } from './open.js'
import { sessionStore } from './session.js'
import { slackStore } from './slack.js'
import { telegramStore } from './telegram.js'

/** SQLite adapter instance: the ports plus the underlying handle for composition roots. */
export interface SqliteStorage extends StorageHandle {
  readonly db: Db
}

/** The ports over an open writable handle (composition roots that own the handle), schema applied. */
export function sqlitePorts(db: Db): StoragePorts {
  runIntegrityMigrations(db)
  for (const ddl of CONFIG_MIGRATIONS) db.exec(ddl)
  return {
    integrity: integrityStore(db),
    session: sessionStore(db),
    collaboration: collaborationStore(db),
    execution: executionStore(db),
    connectors: connectorsStore(db),
    slack: slackStore(db),
    telegram: telegramStore(db),
    config: configStore(db),
  }
}

/** Open the SQLite adapter at `path` (default `:memory:`) with the production schema applied. */
export function openSqliteStorage(path = ':memory:'): SqliteStorage {
  const db = openDb(path)
  return {
    db,
    ports: sqlitePorts(db),
    close: async () => {
      if (db.open) db.close()
    },
  }
}
