import type { Readable } from '../read.js'

/** Lifecycle of an external write: `planned → in_flight → succeeded | uncertain | failed`. */
export type OperationState = 'planned' | 'in_flight' | 'succeeded' | 'uncertain' | 'failed'
export type SettledState = Extract<OperationState, 'succeeded' | 'uncertain' | 'failed'>

/** Stored in `operations.status`; legacy terminal audit rows use `verified`. */
export type OperationStatus = OperationState | 'verified' | 'started'

/** A legacy terminal `operations` audit row. */
export interface OperationRow {
  readonly runId: string
  readonly type: string
  readonly status: 'verified' | 'failed' | 'uncertain' | 'started'
  readonly detail?: string
}

export interface PlannedOperation {
  readonly runId: string
  readonly type: string
  readonly input?: Record<string, unknown>
  readonly idempotencyKey?: string
}

/** One external write, identified across runs by `callKey` (hash of channel, thread, Connector, tool, input). */
export interface PlannedCall extends PlannedOperation {
  readonly callKey: string
}

/** `planned`: a new row to send. Otherwise the existing row for the key, left untouched. */
export type CallPlan =
  | { readonly planned: true; readonly id: number }
  | {
      readonly planned: false
      readonly id: number
      readonly state: OperationStatus
      readonly runId: string
    }

export interface Operation {
  readonly id: number
  readonly runId: string
  readonly type: string
  readonly state: OperationStatus
  readonly idempotencyKey: string | null
  readonly input: Record<string, unknown>
  readonly externalRef: string | null
  readonly detail: string | null
  /** ISO UTC time the row was recorded. */
  readonly plannedAt: string
}

export interface TransitionExtras {
  readonly detail?: string
  readonly externalRef?: string
  /** Append this audit record atomically with a successful transition. */
  readonly audit?: Omit<AuditRecord, 'operationId'>
}

export interface AuditRecord {
  readonly operationId: number
  readonly actor: string
  readonly action: string
  readonly detail?: string
}

export interface AuditEntry {
  readonly operationId: number
  readonly actor: string
  readonly action: string
  readonly detail: string | null
  readonly createdAt: string
}

export interface UncertainOperation {
  readonly id: number
  readonly type: string
  /** Keyed writes can be retried safely; key-less ones must be linked. */
  readonly keyed: boolean
}

/** An operation that did not succeed, as the dashboard reads it. Never its input. */
export interface OperationFailure {
  readonly runId: string
  readonly type: string
  readonly state: 'failed' | 'uncertain'
  /** ISO UTC time the row was recorded. */
  readonly at: string
}

/** Stored operation of a run, as recovery reads it (raw status). */
export interface RecordedOperation {
  readonly runId: string
  readonly type: string
  readonly status: OperationStatus
  readonly detail: string | null
}

/** How a claimed key's operation row is settled together with the key. */
export type KeyOperation =
  | { readonly kind: 'insert'; readonly row: OperationRow }
  | { readonly kind: 'update'; readonly id: number; readonly status: 'verified' | 'failed' }

export type ClaimOutcome = 'claimed' | 'already-done' | 'blocked'

/** Operations ledger, idempotency keys and run manifests (integrity context). */
export interface IntegrityStore {
  /** Append a terminal `operations` row; returns its id. Single-row write. */
  recordOperation(row: OperationRow): Promise<number>
  /** Record an external write as `planned`; returns its id. Single-row write. */
  recordPlanned(op: PlannedOperation): Promise<number>
  /**
   * Atomic plan of a call by key. Returns, without writing, the row this run already recorded
   * for the key, else the key's unsettled row (`planned`, `in_flight`, `uncertain`); otherwise
   * inserts a `planned` row. Of N parallel plans exactly one plans.
   */
  planCall(call: PlannedCall): Promise<CallPlan>
  getOperation(id: number): Promise<Operation | undefined>
  /**
   * Conditional write: move `from → to` only while the row is still in `from`, so
   * concurrent resolution settles once. Returns false (nothing written) when the row
   * already left `from`; rejects with `operation <id> not found` for an unknown id.
   */
  transitionOperation(
    id: number,
    move: { from: OperationState; to: OperationState },
    extras?: TransitionExtras,
  ): Promise<boolean>
  /** Single-row write: set status and detail of an operation by id. */
  setOperationStatus(id: number, status: OperationRow['status'], detail?: string): Promise<void>
  appendAudit(record: AuditRecord): Promise<void>
  listAudit(operationId: number): Promise<AuditEntry[]>
  /** Stored operations of a run in id order, plus keys of the run still `started`. */
  runOperations(runId: string): Promise<{
    recorded: RecordedOperation[]
    startedKeys: string[]
  }>
  /** Ids of operations currently `in_flight`, oldest first. */
  inFlightOperationIds(): Promise<number[]>
  /** Runs with a write still `uncertain`, oldest first. */
  uncertainRunIds(): Promise<string[]>
  /**
   * Idempotent claim: of N concurrent callers for `key` exactly one gets `claimed`
   * (key now `started`); the rest get `blocked` (still `started`) or `already-done`.
   * A `failed` key may be claimed again. Refusal writes nothing.
   */
  claimKey(key: string, runId: string): Promise<ClaimOutcome>
  /**
   * All-or-nothing write (2 items): set the key `done`/`failed` and settle its operation
   * row, so a crash never leaves a done key without its verified row.
   */
  settleKey(key: string, status: 'done' | 'failed', operation: KeyOperation): Promise<void>
  /** Conditional write: release a key stuck `started` as `failed`; no-op otherwise. */
  unblockKey(key: string): Promise<void>
  /** Single-row write: persist a run manifest; returns its id. */
  insertManifest(runId: string, manifestJson: string, verified: boolean): Promise<number>
  getManifestJson(id: number): Promise<string | undefined>
  /** Single-row write: mark a manifest verified. */
  markManifestVerified(id: number): Promise<void>
  hasVerifiedManifest(runId: string): Promise<boolean>
  /** Count of `uncertain` operations; `unavailable` on an older schema. */
  uncertainCount(): Promise<Readable<number>>
  /** Newest backup record time as stored (`null` when none); `unavailable` on an older schema. */
  lastBackupAt(): Promise<Readable<string | null>>
  /** Uncertain operations, oldest first; `unavailable` on an older schema. */
  uncertainList(): Promise<Readable<readonly UncertainOperation[]>>
  /** Failed and uncertain operations recorded at or after `since`, in id order; `unavailable` on an older schema. */
  failuresSince(since: Date): Promise<Readable<OperationFailure[]>>
}
