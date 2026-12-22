import { type Db } from '@learnn/storage-sqlite'

export type QueueStatus = 'queued' | 'running' | 'done' | 'blocked'

export interface QueueItem {
  readonly id: number
  readonly connector: string
  readonly payload: string
  readonly status: QueueStatus
}

/**
 * Durable FIFO per connector. An item leaves `queued` only through an explicit
 * `markDone` / `markBlocked`: a failure never drops it.
 */
export class WorkQueue {
  /** Construction = process start: a `running` row has no live owner, so it is requeued (in place). */
  constructor(private readonly db: Db) {
    db.prepare(`UPDATE connector_queue SET status = 'queued' WHERE status = 'running'`).run()
  }

  enqueue(connector: string, payload: string): number {
    const r = this.db
      .prepare(`INSERT INTO connector_queue (connector, payload) VALUES (?, ?)`)
      .run(connector, payload)
    return Number(r.lastInsertRowid)
  }

  /** Oldest queued item, or `undefined`. */
  peek(connector: string): QueueItem | undefined {
    return this.db
      .prepare(
        `SELECT id, connector, payload, status FROM connector_queue
         WHERE connector = ? AND status = 'queued' ORDER BY id LIMIT 1`,
      )
      .get(connector) as QueueItem | undefined
  }

  /**
   * Atomically claim the oldest queued item (`running`), unless the connector
   * already has one running: one drainer per connector keeps FIFO and
   * at-most-once. Single UPDATE, so concurrent callers cannot both win.
   */
  claim(connector: string): QueueItem | undefined {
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

  /** Give a claimed item back (terminal failure): it stays queued, in place. */
  release(id: number): void {
    this.db
      .prepare(`UPDATE connector_queue SET status = 'queued' WHERE id = ? AND status = 'running'`)
      .run(id)
  }

  /** Idempotent: only a `queued`/`running` item transitions. */
  markDone(id: number): void {
    this.db
      .prepare(
        `UPDATE connector_queue SET status = 'done' WHERE id = ? AND status IN ('queued', 'running')`,
      )
      .run(id)
  }

  /** Held for an admin (e.g. integrity refuses a silent replay). */
  markBlocked(id: number): void {
    this.db
      .prepare(
        `UPDATE connector_queue SET status = 'blocked' WHERE id = ? AND status IN ('queued', 'running')`,
      )
      .run(id)
  }

  depth(connector: string): number {
    const r = this.db
      .prepare(
        `SELECT COUNT(*) AS n FROM connector_queue WHERE connector = ? AND status = 'queued'`,
      )
      .get(connector) as { n: number }
    return r.n
  }

  blocked(connector: string): number {
    const r = this.db
      .prepare(
        `SELECT COUNT(*) AS n FROM connector_queue WHERE connector = ? AND status = 'blocked'`,
      )
      .get(connector) as { n: number }
    return r.n
  }
}
