import { type Db } from '@learnn/storage-sqlite'

/** Why a connector is unavailable. `revoked` never retries; it needs a new key. */
export type UnavailableReason = 'revoked' | 'transient-timeout'

export interface ConnectorState {
  readonly connector: string
  readonly status: 'available' | 'unavailable'
  readonly reason?: UnavailableReason
  readonly updatedAt: string
}

/** The connectors context owns its tables; applied idempotently. */
export const CONNECTOR_MIGRATIONS: readonly string[] = [
  `CREATE TABLE IF NOT EXISTS connector_state (
     connector TEXT PRIMARY KEY,
     status TEXT NOT NULL,
     reason TEXT,
     updated_at TEXT NOT NULL DEFAULT (datetime('now'))
   )`,
  `CREATE TABLE IF NOT EXISTS connector_queue (
     id INTEGER PRIMARY KEY AUTOINCREMENT,
     connector TEXT NOT NULL,
     payload TEXT NOT NULL,
     status TEXT NOT NULL DEFAULT 'queued',
     created_at TEXT NOT NULL DEFAULT (datetime('now'))
   )`,
]

export function runConnectorMigrations(db: Db): void {
  for (const statement of CONNECTOR_MIGRATIONS) db.exec(statement)
}

interface Row {
  connector: string
  status: 'available' | 'unavailable'
  reason: UnavailableReason | null
  updated_at: string
}

const toState = (r: Row): ConnectorState => ({
  connector: r.connector,
  status: r.status,
  ...(r.reason ? { reason: r.reason } : {}),
  updatedAt: r.updated_at,
})

/** Persisted per-connector availability; each connector is tracked independently. */
export class ConnectorStateStore {
  constructor(private readonly db: Db) {}

  markUnavailable(connector: string, reason: UnavailableReason): void {
    this.db
      .prepare(
        `INSERT INTO connector_state (connector, status, reason) VALUES (?, 'unavailable', ?)
         ON CONFLICT(connector) DO UPDATE SET status = 'unavailable', reason = excluded.reason, updated_at = datetime('now')`,
      )
      .run(connector, reason)
  }

  markAvailable(connector: string): void {
    this.db
      .prepare(
        `INSERT INTO connector_state (connector, status, reason) VALUES (?, 'available', NULL)
         ON CONFLICT(connector) DO UPDATE SET status = 'available', reason = NULL, updated_at = datetime('now')`,
      )
      .run(connector)
  }

  /** Unknown connectors read as available. */
  get(connector: string): ConnectorState {
    const row = this.db
      .prepare(`SELECT * FROM connector_state WHERE connector = ?`)
      .get(connector) as Row | undefined
    return row ? toState(row) : { connector, status: 'available', updatedAt: '' }
  }

  /** Skills on an unavailable connector are blocked (revoked key: no execution at all). */
  isBlocked(connector: string): boolean {
    return this.get(connector).status === 'unavailable'
  }

  list(): ConnectorState[] {
    return (this.db.prepare(`SELECT * FROM connector_state ORDER BY connector`).all() as Row[]).map(
      toState,
    )
  }
}
