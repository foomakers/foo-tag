import { type Logger } from '@learnn/shared'
import { tableColumns, type Db } from '@learnn/storage-sqlite'

export type TimingKind = 'reaction' | 'progress' | 'ready'
export interface TimingSample {
  kind: TimingKind
  ms: number
}

export class SessionTimings {
  constructor(
    private readonly db: Db,
    readonly now: () => number = Date.now,
    private readonly logger?: Logger,
  ) {
    db.exec(`CREATE TABLE IF NOT EXISTS session_timings (
      correlation TEXT NOT NULL, kind TEXT NOT NULL, started_ms INTEGER NOT NULL,
      observed_ms INTEGER NOT NULL, PRIMARY KEY (correlation, kind))`)
  }

  capture(correlation: string, kind: TimingKind, startedMs: number): void {
    const observedMs = this.now()
    if (!Number.isSafeInteger(startedMs) || startedMs <= 0 || observedMs < startedMs) return
    try {
      this.db
        .prepare(
          `INSERT INTO session_timings (correlation, kind, started_ms, observed_ms)
          VALUES (?, ?, ?, ?) ON CONFLICT(correlation, kind) DO NOTHING`,
        )
        .run(correlation, kind, startedMs, observedMs)
    } catch {
      this.logger?.warn(
        { event: 'pilot.timing.unavailable', kind },
        'pilot timing could not be recorded',
      )
    }
  }
}

export function readTimings(db: Db): TimingSample[] {
  if (!tableColumns(db, 'session_timings').length) return []
  return db
    .prepare('SELECT kind, observed_ms - started_ms AS ms FROM session_timings')
    .all() as TimingSample[]
}
