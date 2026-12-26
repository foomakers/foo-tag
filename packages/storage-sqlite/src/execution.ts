import type {
  ActiveRun,
  EgressDenial,
  EgressDenials,
  ExecutionStore,
  ModelProxyAudit,
  PatchRecord,
  PatchRepository,
  ProxyAuditRecord,
  ProxyAuditSink,
  ProxyCallMetadata,
  Readable,
  RunCheckpoint,
  RunCheckpointRepository,
  ThreadSandbox,
  ThreadSandboxRepository,
} from '@learnn/shared'
import type { Db } from './open.js'
import { readIfPresent } from './read.js'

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

export class SqliteEgressDenials implements EgressDenials {
  constructor(private readonly db: Db) {
    db.exec(`CREATE TABLE IF NOT EXISTS egress_denials (
      id INTEGER PRIMARY KEY, run TEXT NOT NULL, host TEXT NOT NULL, port INTEGER NOT NULL,
      reason TEXT NOT NULL, timestamp INTEGER NOT NULL
    )`)
  }

  async append(row: EgressDenial): Promise<void> {
    this.db
      .prepare(
        `INSERT INTO egress_denials (run,host,port,reason,timestamp)
      VALUES (@run,@host,@port,@reason,@timestamp)`,
      )
      .run(row)
  }

  async rows(): Promise<EgressDenial[]> {
    return this.db
      .prepare('SELECT run,host,port,reason,timestamp FROM egress_denials ORDER BY id')
      .all() as EgressDenial[]
  }
}

/** Run checkpoints as one JSON document per (conversation, run). */
export class SqliteRunCheckpoints implements RunCheckpointRepository {
  constructor(private readonly db: Db) {
    db.exec(`CREATE TABLE IF NOT EXISTS run_checkpoints (
      conversation TEXT NOT NULL, run_id TEXT NOT NULL, body TEXT NOT NULL,
      PRIMARY KEY (conversation, run_id)
    )`)
  }

  async get(conversation: string, runId: string): Promise<RunCheckpoint | undefined> {
    const row = this.db
      .prepare('SELECT body FROM run_checkpoints WHERE conversation = ? AND run_id = ?')
      .get(conversation, runId) as { body: string } | undefined
    return row && (JSON.parse(row.body) as RunCheckpoint)
  }

  async put(c: RunCheckpoint): Promise<void> {
    this.db
      .prepare(
        'INSERT OR REPLACE INTO run_checkpoints (conversation, run_id, body) VALUES (?, ?, ?)',
      )
      .run(c.conversation, c.runId, JSON.stringify(c))
  }

  async forConversation(conversation: string): Promise<RunCheckpoint[]> {
    const rows = this.db
      .prepare('SELECT body FROM run_checkpoints WHERE conversation = ?')
      .all(conversation) as { body: string }[]
    return rows.map(r => JSON.parse(r.body) as RunCheckpoint)
  }

  async active(): Promise<Readable<ActiveRun[]>> {
    return readIfPresent(
      this.db,
      'run_checkpoints',
      ['conversation', 'body'],
      () =>
        this.db
          .prepare(
            `SELECT conversation, json_extract(body, '$.startedAt') AS startedAt
             FROM run_checkpoints`,
          )
          .all() as ActiveRun[],
    )
  }

  async delete(conversation: string, runId: string): Promise<void> {
    this.db
      .prepare('DELETE FROM run_checkpoints WHERE conversation = ? AND run_id = ?')
      .run(conversation, runId)
  }
}

/** Thread sandboxes as one JSON document per conversation. */
function threadSandboxes(db: Db): ThreadSandboxRepository {
  db.exec(`CREATE TABLE IF NOT EXISTS thread_sandboxes (
    conversation TEXT PRIMARY KEY, body TEXT NOT NULL
  )`)
  const parse = (row: unknown) => JSON.parse((row as { body: string }).body) as ThreadSandbox
  return {
    get: async conversation => {
      const row = db
        .prepare('SELECT body FROM thread_sandboxes WHERE conversation = ?')
        .get(conversation)
      return row === undefined ? undefined : parse(row)
    },
    put: async sandbox => {
      db.prepare('INSERT OR REPLACE INTO thread_sandboxes (conversation, body) VALUES (?, ?)').run(
        sandbox.conversation,
        JSON.stringify(sandbox),
      )
    },
    stopIfIdle: async observed => {
      if (observed.state !== 'idle') return false
      const stopped = JSON.stringify({ ...observed, state: 'stopped' })
      const { changes } = db
        .prepare('UPDATE thread_sandboxes SET body = ? WHERE conversation = ? AND body = ?')
        .run(stopped, observed.conversation, JSON.stringify(observed))
      return changes === 1
    },
    replaceIfCurrent: async (observed, next) => {
      if (next.conversation !== observed.conversation) return false
      const { changes } = db
        .prepare('UPDATE thread_sandboxes SET body = ? WHERE conversation = ? AND body = ?')
        .run(JSON.stringify(next), observed.conversation, JSON.stringify(observed))
      return changes === 1
    },
    list: async () => db.prepare('SELECT body FROM thread_sandboxes').all().map(parse),
  }
}

function patches(db: Db): PatchRepository {
  db.exec(`CREATE TABLE IF NOT EXISTS patches (
    team_id TEXT NOT NULL, channel_id TEXT NOT NULL, name TEXT NOT NULL, body TEXT NOT NULL,
    PRIMARY KEY (team_id, channel_id, name)
  )`)
  const insert = db.prepare(`INSERT INTO patches (team_id, channel_id, name, body)
    VALUES (?, ?, ?, ?) ON CONFLICT (team_id, channel_id, name) DO NOTHING`)
  const select = db.prepare(
    'SELECT body FROM patches WHERE team_id = ? AND channel_id = ? AND name = ?',
  )
  return {
    create: async patch => {
      const { teamId, channelId, name } = patch
      const { changes } = insert.run(teamId, channelId, name, JSON.stringify(patch))
      return changes
        ? { applied: true, value: undefined }
        : { applied: false, reason: 'name-taken' }
    },
    get: async (teamId, channelId, name) => {
      const row = select.get(teamId, channelId, name) as { body: string } | undefined
      return row && (JSON.parse(row.body) as PatchRecord)
    },
  }
}

/** The execution ports over one database, with their tables applied. */
export function executionStore(db: Db): ExecutionStore {
  return {
    proxyAudit: new SqliteAuditSink(db),
    modelAudit: new ProxyAuditStore(db),
    egressDenials: new SqliteEgressDenials(db),
    runCheckpoints: new SqliteRunCheckpoints(db),
    threadSandboxes: threadSandboxes(db),
    patches: patches(db),
  }
}
