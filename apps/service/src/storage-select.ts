import { dirname } from 'node:path'
import type { StoragePorts } from '@learnn/shared'
import { openDynamoPorts } from '@learnn/storage-dynamodb'
import { openDb, sqlitePorts, type Db } from '@learnn/storage-sqlite'

export interface Selected {
  ports: StoragePorts
  dataDir: string
}

/**
 * Synchronous for SQLite (no extra tick on the boot path); a promise only for DynamoDB.
 * `STORAGE=dynamodb` (+ `DYNAMODB_TABLE`, optional `DYNAMODB_ENDPOINT`) composes the DynamoDB
 * adapter and fails fast on a missing table; unset/`sqlite` composes SQLite.
 */
export function selectStorage(
  env: Record<string, string | undefined>,
  dbPath: string,
  db?: Db,
): Selected | Promise<Selected> {
  const kind = env['STORAGE'] ?? 'sqlite'
  if (kind === 'dynamodb')
    return openDynamoPorts(env).then(ports => ({ ports, dataDir: dirname(dbPath) }))
  if (kind !== 'sqlite') throw new Error(`STORAGE must be "sqlite" or "dynamodb", got "${kind}"`)
  const handle = db ?? openDb(dbPath)
  return { ports: sqlitePorts(handle), dataDir: dirname(handle.name) }
}
