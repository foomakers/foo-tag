import type {
  AuditEntry,
  AuditRecord,
  CallPlan,
  IntegrityStore,
  KeyOperation,
  Operation,
  OperationFailure,
  OperationRow,
  OperationStatus,
  RecordedOperation,
  UncertainOperation,
} from '@learnn/shared'
import type { Db } from './open.js'
import { isoUtc, readIfPresent } from './read.js'

type Ledger = Pick<
  IntegrityStore,
  | 'recordOperation'
  | 'recordPlanned'
  | 'planCall'
  | 'getOperation'
  | 'transitionOperation'
  | 'setOperationStatus'
>
type Audit = Pick<IntegrityStore, 'appendAudit' | 'listAudit'>
type Runs = Pick<IntegrityStore, 'runOperations' | 'inFlightOperationIds' | 'uncertainRunIds'>
type Keys = Pick<IntegrityStore, 'claimKey' | 'settleKey' | 'unblockKey'>
type Manifests = Pick<
  IntegrityStore,
  'insertManifest' | 'getManifestJson' | 'markManifestVerified' | 'hasVerifiedManifest'
>
type Reads = Pick<
  IntegrityStore,
  'uncertainCount' | 'lastBackupAt' | 'uncertainList' | 'failuresSince'
>

interface RawOperation {
  id: number
  run_id: string
  type: string
  status: OperationStatus
  idempotency_key: string | null
  input_json: string | null
  external_ref: string | null
  detail: string | null
  created_at: string
}

function insertOperation(db: Db, row: OperationRow): number {
  const result = db
    .prepare(`INSERT INTO operations (run_id, type, status, detail) VALUES (?, ?, ?, ?)`)
    .run(row.runId, row.type, row.status, row.detail ?? null)
  return Number(result.lastInsertRowid)
}

function selectOperation(db: Db, id: number): Operation | undefined {
  const r = db.prepare(`SELECT * FROM operations WHERE id = ?`).get(id) as RawOperation | undefined
  return (
    r && {
      id: r.id,
      runId: r.run_id,
      type: r.type,
      state: r.status,
      idempotencyKey: r.idempotency_key,
      input: JSON.parse(r.input_json ?? '{}') as Record<string, unknown>,
      externalRef: r.external_ref,
      detail: r.detail,
      plannedAt: isoUtc(r.created_at),
    }
  )
}

/** Plan under an IMMEDIATE lock: the service and the CLI are separate processes. */
const planCall = (db: Db) =>
  db.transaction((c: Parameters<IntegrityStore['planCall']>[0]): CallPlan => {
    const existing = db
      .prepare(
        `SELECT id, status, run_id FROM operations WHERE call_key = ? AND (run_id = ? OR status IN ('planned', 'in_flight', 'uncertain'))
         ORDER BY run_id = ? DESC, id LIMIT 1`,
      )
      .get(c.callKey, c.runId, c.runId) as
      | { id: number; status: OperationStatus; run_id: string }
      | undefined
    if (existing)
      return { planned: false, id: existing.id, state: existing.status, runId: existing.run_id }
    const result = db
      .prepare(
        `INSERT INTO operations (run_id, type, status, idempotency_key, input_json, call_key)
       VALUES (?, ?, 'planned', ?, ?, ?)`,
      )
      .run(c.runId, c.type, c.idempotencyKey ?? null, JSON.stringify(c.input ?? {}), c.callKey)
    return { planned: true, id: Number(result.lastInsertRowid) }
  })

function insertAudit(db: Db, a: AuditRecord): void {
  db.prepare(
    `INSERT INTO operation_audit (operation_id, actor, action, detail) VALUES (?, ?, ?, ?)`,
  ).run(a.operationId, a.actor, a.action, a.detail ?? null)
}

const ledger = (db: Db): Ledger => ({
  planCall: async c => planCall(db).immediate(c),
  recordOperation: async row => insertOperation(db, row),
  recordPlanned: async op => {
    const result = db
      .prepare(
        `INSERT INTO operations (run_id, type, status, idempotency_key, input_json)
       VALUES (?, ?, 'planned', ?, ?)`,
      )
      .run(op.runId, op.type, op.idempotencyKey ?? null, JSON.stringify(op.input ?? {}))
    return Number(result.lastInsertRowid)
  },
  getOperation: async id => selectOperation(db, id),
  transitionOperation: async (id, { from, to }, extras = {}) => {
    const apply = () => {
      const result = db
        .prepare(
          `UPDATE operations SET status = ?, detail = COALESCE(?, detail), external_ref = COALESCE(?, external_ref)
         WHERE id = ? AND status = ?`,
        )
        .run(to, extras.detail ?? null, extras.externalRef ?? null, id, from)
      if (result.changes === 1) {
        if (extras.audit) insertAudit(db, { ...extras.audit, operationId: id })
        return true
      }
      if (!selectOperation(db, id)) throw new Error(`operation ${id} not found`)
      return false
    }
    return extras.audit ? db.transaction(apply)() : apply()
  },
  setOperationStatus: async (id, status, detail) => {
    db.prepare(`UPDATE operations SET status = ?, detail = ? WHERE id = ?`).run(
      status,
      detail ?? null,
      id,
    )
  },
})

const audit = (db: Db): Audit => ({
  appendAudit: async a => insertAudit(db, a),
  listAudit: async operationId => {
    const rows = db
      .prepare(
        `SELECT operation_id, actor, action, detail, created_at FROM operation_audit WHERE operation_id = ? ORDER BY id`,
      )
      .all(operationId) as {
      operation_id: number
      actor: string
      action: string
      detail: string | null
      created_at: string
    }[]
    return rows.map(
      (r): AuditEntry => ({
        operationId: r.operation_id,
        actor: r.actor,
        action: r.action,
        detail: r.detail,
        createdAt: r.created_at,
      }),
    )
  },
})

const runs = (db: Db): Runs => ({
  runOperations: async runId => {
    const rows = db
      .prepare(`SELECT run_id, type, status, detail FROM operations WHERE run_id = ? ORDER BY id`)
      .all(runId) as {
      run_id: string
      type: string
      status: OperationStatus
      detail: string | null
    }[]
    const recorded = rows.map(
      (r): RecordedOperation => ({
        runId: r.run_id,
        type: r.type,
        status: r.status,
        detail: r.detail,
      }),
    )
    const started = db
      .prepare(
        `SELECT key FROM operation_keys WHERE run_id = ? AND status = 'started' ORDER BY key`,
      )
      .all(runId) as { key: string }[]
    return { recorded, startedKeys: started.map(r => r.key) }
  },
  inFlightOperationIds: async () =>
    (
      db.prepare(`SELECT id FROM operations WHERE status = 'in_flight'`).all() as { id: number }[]
    ).map(r => r.id),
  uncertainRunIds: async () =>
    (
      db
        .prepare(
          `SELECT run_id FROM operations WHERE status = 'uncertain' GROUP BY run_id ORDER BY MIN(id)`,
        )
        .all() as { run_id: string }[]
    ).map(r => r.run_id),
})

const keys = (db: Db): Keys => {
  const claim = db.transaction((key: string, runId: string) => {
    const row = db.prepare(`SELECT status FROM operation_keys WHERE key = ?`).get(key) as
      | { status: string }
      | undefined
    if (row?.status === 'done') return 'already-done' as const
    if (row?.status === 'started') return 'blocked' as const
    db.prepare(
      `INSERT INTO operation_keys (key, run_id, status) VALUES (?, ?, 'started')
       ON CONFLICT(key) DO UPDATE SET status = 'started', run_id = excluded.run_id, updated_at = datetime('now')`,
    ).run(key, runId)
    return 'claimed' as const
  })
  const settle = db.transaction(
    (key: string, status: 'done' | 'failed', operation: KeyOperation) => {
      db.prepare(
        `UPDATE operation_keys SET status = ?, updated_at = datetime('now') WHERE key = ?`,
      ).run(status, key)
      if (operation.kind === 'insert') insertOperation(db, operation.row)
      else
        db.prepare(`UPDATE operations SET status = ? WHERE id = ?`).run(
          operation.status,
          operation.id,
        )
    },
  )
  return {
    claimKey: async (key, runId) => claim(key, runId),
    settleKey: async (key, status, operation) => settle(key, status, operation),
    unblockKey: async key => {
      db.prepare(
        `UPDATE operation_keys SET status = 'failed' WHERE key = ? AND status = 'started'`,
      ).run(key)
    },
  }
}

const manifests = (db: Db): Manifests => ({
  insertManifest: async (runId, manifestJson, verified) => {
    const inserted = db
      .prepare(`INSERT INTO manifests (run_id, manifest_json, verified) VALUES (?, ?, ?)`)
      .run(runId, manifestJson, verified ? 1 : 0)
    return Number(inserted.lastInsertRowid)
  },
  getManifestJson: async id =>
    (
      db.prepare(`SELECT manifest_json AS json FROM manifests WHERE id = ?`).get(id) as
        | { json: string }
        | undefined
    )?.json,
  markManifestVerified: async id => {
    db.prepare(`UPDATE manifests SET verified = 1 WHERE id = ?`).run(id)
  },
  hasVerifiedManifest: async runId =>
    db.prepare(`SELECT 1 FROM manifests WHERE run_id = ? AND verified = 1 LIMIT 1`).get(runId) !==
    undefined,
})

const reads = (db: Db): Reads => ({
  uncertainCount: async () =>
    readIfPresent(db, 'operations', ['status'], () => {
      const row = db
        .prepare(`SELECT COUNT(*) AS n FROM operations WHERE status = 'uncertain'`)
        .get() as { n: number }
      return row.n
    }),
  lastBackupAt: async () =>
    readIfPresent(db, 'backups', ['created_at'], () => {
      const row = db.prepare('SELECT MAX(created_at) AS at FROM backups').get() as {
        at: string | null
      }
      return row.at
    }),
  uncertainList: async () =>
    readIfPresent(db, 'operations', ['status', 'idempotency_key'], () =>
      (
        db
          .prepare(
            `SELECT id, type, idempotency_key IS NOT NULL AS keyed FROM operations WHERE status = 'uncertain' ORDER BY id`,
          )
          .all() as { id: number; type: string; keyed: number }[]
      ).map((r): UncertainOperation => ({ id: r.id, type: r.type, keyed: r.keyed === 1 })),
    ),
  failuresSince: async since =>
    readIfPresent(db, 'operations', ['run_id', 'type', 'status', 'created_at'], () =>
      (
        db
          .prepare(
            `SELECT run_id AS runId, type, status AS state, created_at AS at FROM operations
             WHERE status IN ('failed', 'uncertain') AND created_at >= datetime(?) ORDER BY id`,
          )
          .all(since.toISOString()) as OperationFailure[]
      ).map(r => ({ ...r, at: isoUtc(r.at) })),
    ),
})

/** SQLite implementation of the integrity ports over an open database. */
export const integrityStore = (db: Db): IntegrityStore => ({
  ...ledger(db),
  ...audit(db),
  ...runs(db),
  ...keys(db),
  ...manifests(db),
  ...reads(db),
})
