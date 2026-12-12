import type Database from 'better-sqlite3'

export interface ProxyCallMetadata {
  job: string
  run: string
  generation: number
  method: string
  path: string
  outcome:
    | 'forward'
    | 'rejected-capability'
    | 'refused-provider'
    | 'refused-budget'
    | 'invalid-request'
  bytes: number
  timestamp: number
}

export class ProxyAuditStore {
  constructor(private readonly db: Database.Database) {
    db.exec(`CREATE TABLE IF NOT EXISTS model_proxy_audit (
      id INTEGER PRIMARY KEY, job TEXT NOT NULL, run TEXT NOT NULL, generation INTEGER NOT NULL,
      method TEXT NOT NULL, path TEXT NOT NULL, outcome TEXT NOT NULL, bytes INTEGER NOT NULL,
      timestamp INTEGER NOT NULL
    )`)
  }

  append(row: ProxyCallMetadata): void {
    this.db
      .prepare(
        `INSERT INTO model_proxy_audit
      (job,run,generation,method,path,outcome,bytes,timestamp)
      VALUES (@job,@run,@generation,@method,@path,@outcome,@bytes,@timestamp)`,
      )
      .run(row)
  }

  rows(): ProxyCallMetadata[] {
    return this.db
      .prepare(
        `SELECT job,run,generation,method,path,outcome,bytes,timestamp
      FROM model_proxy_audit ORDER BY id`,
      )
      .all() as ProxyCallMetadata[]
  }
}
