import {
  UNAVAILABLE,
  connectorCallRecordSchema,
  isTrackerId,
  parseTrackerId,
  type ChannelTrackerStore,
  type ConnectorAuditLog,
  type ConnectorCallRecord,
  type ConnectorReads,
  type ConnectorState,
  type ConnectorStateStore,
  type ConnectorSummary,
  type ConnectorsStore,
  type QueueItem,
  type Readable,
  type TrackerId,
  type UnavailableReason,
  type WorkQueue,
} from '@learnn/shared'
import type { Db } from './open.js'
import { readIfPresent, tableColumns } from './read.js'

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
  `CREATE TABLE IF NOT EXISTS connector_audit (
     id INTEGER PRIMARY KEY AUTOINCREMENT,
     channel_id TEXT NOT NULL,
     thread_ts TEXT NOT NULL,
     user_id TEXT NOT NULL,
     connector TEXT NOT NULL,
     tool TEXT NOT NULL,
     outcome TEXT NOT NULL,
     at TEXT NOT NULL
   )`,
  // The tracker answered for one repository of a channel (#161). Rows of the older
  // `channel_trackers` do not name their repository, so they are not carried over.
  `CREATE TABLE IF NOT EXISTS repository_trackers (
     team_id TEXT NOT NULL,
     channel_id TEXT NOT NULL,
     repo TEXT NOT NULL,
     tracker TEXT NOT NULL,
     updated_at TEXT NOT NULL DEFAULT (datetime('now')),
     PRIMARY KEY (team_id, channel_id, repo)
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

/** Synchronous, so a caller can include it in its transaction. */
export function writeAvailable(db: Db, connector: string): void {
  db.prepare(
    `INSERT INTO connector_state (connector, status, reason) VALUES (?, 'available', NULL)
         ON CONFLICT(connector) DO UPDATE SET status = 'available', reason = NULL, updated_at = datetime('now')`,
  ).run(connector)
}

export class SqliteConnectorState implements ConnectorStateStore {
  constructor(private readonly db: Db) {}

  async markUnavailable(connector: string, reason: UnavailableReason): Promise<void> {
    this.db
      .prepare(
        `INSERT INTO connector_state (connector, status, reason) VALUES (?, 'unavailable', ?)
         ON CONFLICT(connector) DO UPDATE SET status = 'unavailable', reason = excluded.reason, updated_at = datetime('now')`,
      )
      .run(connector, reason)
  }

  async markAvailable(connector: string): Promise<void> {
    writeAvailable(this.db, connector)
  }

  async get(connector: string): Promise<ConnectorState> {
    const row = this.db
      .prepare(`SELECT * FROM connector_state WHERE connector = ?`)
      .get(connector) as Row | undefined
    return row ? toState(row) : { connector, status: 'available', updatedAt: '' }
  }

  async isBlocked(connector: string): Promise<boolean> {
    return (await this.get(connector)).status === 'unavailable'
  }

  async list(): Promise<ConnectorState[]> {
    return (this.db.prepare(`SELECT * FROM connector_state ORDER BY connector`).all() as Row[]).map(
      toState,
    )
  }
}

export class SqliteWorkQueue implements WorkQueue {
  constructor(private readonly db: Db) {}

  async recoverRunning(): Promise<number> {
    return this.db
      .prepare(`UPDATE connector_queue SET status = 'queued' WHERE status = 'running'`)
      .run().changes
  }

  async enqueue(connector: string, payload: string): Promise<number> {
    const r = this.db
      .prepare(`INSERT INTO connector_queue (connector, payload) VALUES (?, ?)`)
      .run(connector, payload)
    return Number(r.lastInsertRowid)
  }

  async peek(connector: string): Promise<QueueItem | undefined> {
    return this.db
      .prepare(
        `SELECT id, connector, payload, status FROM connector_queue
         WHERE connector = ? AND status = 'queued' ORDER BY id LIMIT 1`,
      )
      .get(connector) as QueueItem | undefined
  }

  /** Single UPDATE, so concurrent callers cannot both win. */
  async claim(connector: string): Promise<QueueItem | undefined> {
    return this.db
      .prepare(
        `UPDATE connector_queue SET status = 'running'
         WHERE id = (SELECT id FROM connector_queue
                     WHERE connector = @c AND status = 'queued' ORDER BY id LIMIT 1)
           AND NOT EXISTS (SELECT 1 FROM connector_queue WHERE connector = @c AND status = 'running')
         RETURNING id, connector, payload, status`,
      )
      .get({ c: connector }) as QueueItem | undefined
  }

  async release(id: number): Promise<void> {
    this.db
      .prepare(`UPDATE connector_queue SET status = 'queued' WHERE id = ? AND status = 'running'`)
      .run(id)
  }

  async markDone(id: number): Promise<void> {
    this.db
      .prepare(
        `UPDATE connector_queue SET status = 'done' WHERE id = ? AND status IN ('queued', 'running')`,
      )
      .run(id)
  }

  async markBlocked(id: number): Promise<void> {
    this.db
      .prepare(
        `UPDATE connector_queue SET status = 'blocked' WHERE id = ? AND status IN ('queued', 'running')`,
      )
      .run(id)
  }

  async depth(connector: string): Promise<number> {
    const r = this.db
      .prepare(
        `SELECT COUNT(*) AS n FROM connector_queue WHERE connector = ? AND status = 'queued'`,
      )
      .get(connector) as { n: number }
    return r.n
  }

  async blocked(connector: string): Promise<number> {
    const r = this.db
      .prepare(
        `SELECT COUNT(*) AS n FROM connector_queue WHERE connector = ? AND status = 'blocked'`,
      )
      .get(connector) as { n: number }
    return r.n
  }
}

export class SqliteChannelTrackers implements ChannelTrackerStore {
  constructor(private readonly db: Db) {}

  async get(teamId: string, channelId: string, repo: string): Promise<TrackerId | undefined> {
    const row = this.db
      .prepare(
        'SELECT tracker FROM repository_trackers WHERE team_id = ? AND channel_id = ? AND repo = ?',
      )
      .get(teamId, channelId, repo) as { tracker: string } | undefined
    const id = row && parseTrackerId(row.tracker)
    return id && isTrackerId(id) ? id : undefined
  }

  async set(teamId: string, channelId: string, repo: string, tracker: TrackerId): Promise<void> {
    this.db
      .prepare(
        `INSERT INTO repository_trackers (team_id, channel_id, repo, tracker) VALUES (?, ?, ?, ?)
         ON CONFLICT(team_id, channel_id, repo) DO UPDATE SET tracker = excluded.tracker, updated_at = datetime('now')`,
      )
      .run(teamId, channelId, repo, tracker)
  }
}

export class SqliteConnectorAudit implements ConnectorAuditLog {
  constructor(private readonly db: Db) {}

  async append(record: ConnectorCallRecord): Promise<void> {
    const r = connectorCallRecordSchema.parse(record)
    this.db
      .prepare(
        `INSERT INTO connector_audit (channel_id, thread_ts, user_id, connector, tool, outcome, at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(r.channelId, r.threadTs, r.userId, r.connector, r.tool, r.outcome, r.at)
  }

  async list(): Promise<ConnectorCallRecord[]> {
    const rows = this.db.prepare(`SELECT * FROM connector_audit ORDER BY id`).all() as Array<{
      channel_id: string
      thread_ts: string
      user_id: string
      connector: string
      tool: string
      outcome: ConnectorCallRecord['outcome']
      at: string
    }>
    return rows.map(r =>
      connectorCallRecordSchema.parse({
        channelId: r.channel_id,
        threadTs: r.thread_ts,
        userId: r.user_id,
        connector: r.connector,
        tool: r.tool,
        outcome: r.outcome,
        at: r.at,
      }),
    )
  }
}

/** Read-only per-connector state + queue counts; "not available" when the tables are absent. */
function readConnectorStates(db: Db): Readable<ConnectorSummary[]> {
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

/** Read-only connector reads; never migrates (safe on a read-only handle). */
export function connectorReads(db: Db): ConnectorReads {
  return { states: async () => readConnectorStates(db) }
}

/** The connector ports over one database, with their tables applied. */
export function connectorsStore(db: Db): ConnectorsStore {
  runConnectorMigrations(db)
  return {
    state: new SqliteConnectorState(db),
    queue: new SqliteWorkQueue(db),
    channelTrackers: new SqliteChannelTrackers(db),
    reads: connectorReads(db),
    audit: new SqliteConnectorAudit(db),
  }
}
