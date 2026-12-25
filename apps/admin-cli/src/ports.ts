import type {
  AllowlistStore,
  CollaborationReads,
  ConnectorReads,
  IntegrityStore,
  SessionStore,
} from '@learnn/shared'
import { openDynamoPorts } from '@learnn/storage-dynamodb'
import {
  collaborationReads,
  connectorReads,
  integrityStore,
  sessionStore,
  SqliteAllowlistStore,
  type Db,
} from '@learnn/storage-sqlite'
import { bootstrapDb, dynamoFailure, type Boot } from './bootstrap.js'
import { fail, pass } from './check.js'

/** Snapshot reads for `status`/KPIs: never migrate; a missing table/column reads `unavailable`. */
export interface ReadPorts {
  readonly integrity: IntegrityStore
  readonly session: SessionStore
  readonly collaboration: CollaborationReads
  readonly connectors: ConnectorReads
}

/** Read ports over the service's database; safe on a read-only handle. */
export const readPorts = (db: Db): ReadPorts => ({
  integrity: integrityStore(db),
  session: sessionStore(db),
  collaboration: collaborationReads(db),
  connectors: connectorReads(db),
})

/** Ports for the operator write commands (`op`, `grant`); no migration on the service's database. */
export interface OperatorPorts {
  readonly integrity: IntegrityStore
  readonly allowlist: AllowlistStore
}

export const operatorPorts = (db: Db): OperatorPorts => ({
  integrity: integrityStore(db),
  allowlist: new SqliteAllowlistStore(db),
})

export interface Store extends ReadPorts, OperatorPorts {
  close(): void
}

/** `STORAGE` selects the store as in the service; never creates, migrates or seeds. */
export async function openStore(
  env: NodeJS.ProcessEnv,
  openSqlite: (path: string) => Boot<Db> = bootstrapDb,
): Promise<Boot<Store>> {
  const kind = env['STORAGE'] ?? 'sqlite'
  if (kind === 'dynamodb') return openDynamoStore(env)
  if (kind !== 'sqlite')
    return { check: fail('database', 'STORAGE must be "sqlite" or "dynamodb"') }
  const { value: db, check } = openSqlite(env['DB_PATH'] ?? '')
  if (!db) return { check }
  return { value: { ...readPorts(db), ...operatorPorts(db), close: () => void db.close() }, check }
}

async function openDynamoStore(env: NodeJS.ProcessEnv): Promise<Boot<Store>> {
  if (!env['DYNAMODB_TABLE'])
    return { check: fail('database', 'DYNAMODB_TABLE is required when STORAGE=dynamodb') }
  try {
    const { collaboration, connectors, integrity, session } = await openDynamoPorts(env)
    return {
      value: {
        integrity,
        session,
        collaboration: collaboration.reads,
        connectors: connectors.reads,
        allowlist: collaboration.allowlist,
        close: () => {},
      },
      check: pass('database', 'opened the DynamoDB table'),
    }
  } catch (err) {
    return { check: dynamoFailure(err) }
  }
}
