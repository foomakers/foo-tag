import type {
  AllowlistStore,
  CollaborationReads,
  ConnectorReads,
  IntegrityStore,
  SessionStore,
} from '@learnn/shared'
import {
  collaborationReads,
  connectorReads,
  integrityStore,
  sessionStore,
  SqliteAllowlistStore,
  type Db,
} from '@learnn/storage-sqlite'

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
