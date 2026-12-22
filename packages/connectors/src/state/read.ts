import { UNAVAILABLE, type Readable } from '@learnn/shared'
import type { UnavailableReason } from './connector-state.js'
import { readIfPresent, tableColumns, type Db } from '@learnn/storage-sqlite'

export interface ConnectorSummary {
  readonly connector: string
  readonly status: 'available' | 'unavailable'
  readonly reason?: UnavailableReason
  readonly queued: number
  readonly blocked: number
}

/** Read-only per-connector state + queue counts; "not available" when the tables are absent. */
export function readConnectorStates(db: Db): Readable<ConnectorSummary[]> {
  if (!tableColumns(db, 'connector_queue').includes('status')) return UNAVAILABLE
  return readIfPresent(db, 'connector_state', ['connector', 'status', 'reason'], () => {
    const rows = db
      .prepare(
        `SELECT c.connector AS connector,
                COALESCE(s.status, 'available') AS status, s.reason AS reason,
                (SELECT COUNT(*) FROM connector_queue q WHERE q.connector = c.connector AND q.status = 'queued') AS queued,
                (SELECT COUNT(*) FROM connector_queue q WHERE q.connector = c.connector AND q.status = 'blocked') AS blocked
         FROM (SELECT connector FROM connector_state UNION SELECT connector FROM connector_queue) c
         LEFT JOIN connector_state s ON s.connector = c.connector
         ORDER BY c.connector`,
      )
      .all() as Array<{
      connector: string
      status: 'available' | 'unavailable'
      reason: UnavailableReason | null
      queued: number
      blocked: number
    }>
    return rows.map(({ reason, ...r }) => ({ ...r, ...(reason ? { reason } : {}) }))
  })
}
