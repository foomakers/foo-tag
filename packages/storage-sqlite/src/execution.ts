import type {
  ExecutionStore,
  ModelProxyAudit,
  ProxyAuditRecord,
  ProxyAuditSink,
  ProxyCallMetadata,
} from '@learnn/shared'
import type { Db } from './open.js'

/** SQLite-backed credential-proxy audit sink. Table has no body column. */
export class SqliteAuditSink implements ProxyAuditSink {
  private readonly insert
  constructor(db: Db) {
    db.exec(
      'CREATE TABLE IF NOT EXISTS proxy_audit (method TEXT NOT NULL, path TEXT NOT NULL, outcome TEXT NOT NULL, bytes INTEGER)',
    )
    this.insert = db.prepare(
      'INSERT INTO proxy_audit (method, path, outcome, bytes) VALUES (@method, @path, @outcome, @bytes)',
    )
  }
  async record(e: ProxyAuditRecord): Promise<void> {
    this.insert.run({ method: e.method, path: e.path, outcome: e.outcome, bytes: e.bytes ?? null })
  }
}

export class ProxyAuditStore implements ModelProxyAudit {
  constructor(private readonly db: Db) {
    db.exec(`CREATE TABLE IF NOT EXISTS model_proxy_audit (
      id INTEGER PRIMARY KEY, job TEXT NOT NULL, run TEXT NOT NULL, generation INTEGER NOT NULL,
      method TEXT NOT NULL, path TEXT NOT NULL, outcome TEXT NOT NULL, bytes INTEGER NOT NULL,
      timestamp INTEGER NOT NULL
    )`)
  }

  async append(row: ProxyCallMetadata): Promise<void> {
    this.db
      .prepare(
        `INSERT INTO model_proxy_audit
      (job,run,generation,method,path,outcome,bytes,timestamp)
      VALUES (@job,@run,@generation,@method,@path,@outcome,@bytes,@timestamp)`,
      )
      .run(row)
  }

  async rows(): Promise<ProxyCallMetadata[]> {
    return this.db
      .prepare(
        `SELECT job,run,generation,method,path,outcome,bytes,timestamp
      FROM model_proxy_audit ORDER BY id`,
      )
      .all() as ProxyCallMetadata[]
  }
}

/** The execution ports over one database, with their tables applied. */
export function executionStore(db: Db): ExecutionStore {
  return { proxyAudit: new SqliteAuditSink(db), modelAudit: new ProxyAuditStore(db) }
}
