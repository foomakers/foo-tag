import type { Db } from '@learnn/shared'

export type QueueStatus = 'queued' | 'done' | 'blocked'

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
  constructor(private readonly db: Db) {}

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

  /** Idempotent: only a `queued` item transitions. */
  markDone(id: number): void {
    this.db
      .prepare(`UPDATE connector_queue SET status = 'done' WHERE id = ? AND status = 'queued'`)
      .run(id)
  }

  /** Held for an admin (e.g. integrity refuses a silent replay). */
  markBlocked(id: number): void {
    this.db
      .prepare(`UPDATE connector_queue SET status = 'blocked' WHERE id = ? AND status = 'queued'`)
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
